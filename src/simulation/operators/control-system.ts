/**
 * ControlSystemOperator - auto-tuned process controllers.
 *
 * Loops are continuous. Before a step, each actuator is put where it is
 * expected to be over it (beginStep); once the step is ACCEPTED the loop is
 * solved over the same stretch: read sensor, derive gains from the current
 * plant state, integrate, move the actuator at its rate limit
 * (applyConstraints). What the step got wrong by the difference is part of the
 * error it is held to (stepError).
 *
 * DESIGN NOTES
 *
 * - Gains are DERIVED, not tuned. Every template below reduces the process
 *   to an integrating model dy/dt = k'·q whose k' is readable from the live
 *   state (surface area x density for levels, vapor compliance for
 *   pressures, saturation-line slope for heater-pressure). SIMC/lambda
 *   tuning then gives Kp = 1/(k'·λ), Ti = 4λ. The one user knob,
 *   `aggressiveness`, scales λ. Because k' and the actuator flow gain are
 *   re-evaluated every step, the controller is continuously gain-scheduled
 *   to the operating point.
 *
 * - Position form (u = Kp·e + I, dI = Ki·e·dt), with the integral stored. The
 *   velocity form (Δu = Kp·Δe + Ki·e·dt) stores nothing but the last output,
 *   so its proportional part exists only as a running sum of changes, and
 *   anything that loses one change and not its opposite - a stroke limit, an
 *   end stop, a gain that moved in between - walks the output away for good.
 *   Here the proportional part is always exactly Kp·e. The integral is the
 *   loop's estimate of the STEADY output, so it is held inside the actuator's
 *   band, which is all the anti-windup there is. It is set from the output on
 *   going to automatic, so starting and leaving manual are bumpless
 *   unless the error found there asks for more than the band can balance.
 *
 * - Controllers are devices, not physics: rate limits, saturation, and the
 *   rod-controller deadband are properties of real hardware and are allowed
 *   here (the physics model itself remains clamp-free).
 *
 * - Misconfigured controllers (missing sensor/actuator targets) throw:
 *   a controller silently doing nothing is the worst failure mode.
 */

import { PD_SLIP, pumpDischargePaths, pumpShutoffFraction } from './pump-curve';
import { SimulationState, ControllerState, ControllerSignal, ControllerSensorKind, FlowNode, PumpState, ValveState } from '../types';
import { ConstraintOperator } from '../rk45-solver';
import type { PhaseLayers } from '../../types';
import { cloneSimulationState } from '../solver';
import { coolantOf } from '../coolant';
import { nodeGasVolume } from '../mixture-properties';
import { nodeVoidProfile, profileLayers } from './phase-profile';
import { evaluateOtsgSections, otsgMetalZones } from './otsg-operator';
import { otsgZoneOverlaps } from '../otsg';
import { nodeHeatCapacity } from './rate-operators';
import {
  nodeLiquidDensity,
  calculateLiquidLevelWithObstructions,
} from './connection-hydraulics';

/**
 * Seconds between scans of the cabinet a loop stands for. A real DCS scans at
 * 0.1-1 s; this sits in the middle and is comfortably faster than the fastest
 * lambda below (5 s for flow). It sets the loop's lag (see `lagged`).
 * Per-controller override: `scanPeriod`.
 */
const DEFAULT_SCAN_PERIOD = 0.5;

/** Seconds a relief valve or blowout panel takes to open (or a relief to shut). */
const FULL_STROKE_SECONDS = 0.3;


/** Default closed-loop time constants per sensor kind (s), before the
 *  aggressiveness scaling. Chosen like DCS commissioning defaults: slow
 *  enough to be robust to the k' estimate being off by 2-3x. */
const LAMBDA_DEFAULTS: Record<string, number> = {
  'node-level': 30,
  'node-pressure': 15,
  'node-temperature': 60,
  'connection-flow': 5,
  // A boiler's section boundaries move on its inventory time constant -
  // minutes, not seconds - and feed changes reach them through the whole
  // tube length, so this loop wants to be slow.
  'otsg-superheat-fraction': 90,
  // The outlet temperature is the same boiler on the same clock: feed has to
  // cross the economizer and the evaporator before it reaches the section
  // whose outlet this reads. It was MISSING here, so it silently took the 30
  // below - and at the Xe-100's aggressiveness 2.5 that is a 12 s closed loop
  // on a process that answers in minutes. Starting 100 K out, the loop drove
  // feed hard enough to overshoot the setpoint by 130 K inside 100 s and
  // flood the tube, which collapsed the superheat section the gain is scaled
  // on (processIntegratingGain) and left it crawling back for an hour.
  'otsg-outlet-temperature': 90,
};

/** How many closed-loop time constants a loop may sit at an authority limit,
 *  making no progress, before checkAuthority() calls it stuck. A SIMC loop
 *  settles in a few lambda, so ten of them without the error shrinking is not
 *  a slow loop - it is a device that cannot do the duty. Generous on purpose:
 *  this fires on genuine mis-sizing, and a startup transient that pins a valve
 *  while the plant is still far from its design point must be allowed to
 *  finish without crying wolf. */
const AUTHORITY_LAMBDAS = 10;

/** How much bigger the error must have grown, while the device sat at its
 *  stop, before checkAuthority() calls it a runaway rather than a loop that is
 *  merely stuck. Dimensionless on purpose - a doubling means the same thing
 *  for a level, a pressure and a temperature - because the alternative is an
 *  absolute epsilon per sensor kind. Stuck-but-stable must NOT be reported:
 *  every one-sided device in a plant sits at its rest position with a
 *  constant error that nothing is trying to remove. */
const AUTHORITY_ERROR_GROWTH = 2;

/** Rod controller proportional bands: full rod speed at this much error,
 *  with a dead band to keep rods from dithering. Power errors are fractions
 *  of nominal; temperature errors are Kelvin (the T_avg program of a real
 *  PWR - holding coolant temperature automatically matches reactor power to
 *  the heat the steam side is actually removing, so the primary can never
 *  bottle up against a closed governor). */
const ROD_BANDS: Record<string, { band: number; deadband: number }> = {
  'reactor-power': { band: 0.05, deadband: 0.002 },   // fraction of nominal
  // Temperature band is wide and the deadband generous (real plants use
  // ~±1 K) because the loop transport delay is tens of seconds - rods that
  // chase small temperature errors against that delay hunt forever. Inside
  // the deadband the reactor's own temperature/density coefficients hold the
  // operating point.
  'node-temperature': { band: 12, deadband: 1.0 },    // Kelvin
  'node-pressure': { band: 5e5, deadband: 2e4 },      // Pa (e.g. BWR dome pressure)
};

export class ControlSystemOperator implements ConstraintOperator {
  name = 'ControlSystem';
  /**
   * ACCEPTED states only, not candidates. A PI carries its integral from step
   * to step, so stepping it on a candidate that is then rejected rewinds it.
   */
  postAcceptOnly = true;

  /**
   * Put every actuator where it will be, on average, over a step of dt: on its
   * way to what its loop last asked for, at its rate limit. The step's flows
   * and heat are worked out for that position; where it really got to is
   * settled from the state the step ends in (applyConstraints).
   */
  beginStep(state: SimulationState, dt: number): void {
    for (const [, valve] of state.components.valves) {
      if (!valve.relief && !valve.blowout) continue;
      valve.due = this.timeToTrip(state, valve) <= dt;
      const from = valve.position;
      valve.planned = this.popStroke(valve, dt);
      // Partway along until it gets there, and there for the rest of the step
      const moving = Math.min(1, Math.abs(valve.planned - from) * FULL_STROKE_SECONDS / dt);
      valve.position = valve.planned + (from - valve.planned) * moving / 2;
    }
    for (const [, ctl] of state.components.controllers ?? []) {
      if (this.cannotMove(state, ctl)) { ctl.planned = undefined; continue; }
      const from = this.actuatorPosition(state, ctl);
      ctl.actual = from;
      ctl.planned = this.stroke(ctl, from, dt);
      if (ctl.actuator.kind === 'control-rods') {
        // reactivity is worked out stage by stage, so the rods move with it
        state.neutronics.controlRodSpeed = (ctl.planned - from) / dt;
      } else {
        // A pump's own inertia follows its speed setting through the stages.
        this.writeActuator(state, ctl, ctl.actuator.kind === 'pump-speed' ? ctl.planned : (from + ctl.planned) / 2);
      }
    }
  }

  /**
   * What the step got wrong by not knowing how the loops would answer it. The
   * plant was given each actuator where beginStep expected it; `to`, the state
   * that came of it, says where the loop would have had it. The difference,
   * over the step, is flow (or heat, or reactivity) that should have been
   * otherwise: as a share of what the loop controls, the worst of them.
   */
  stepError(to: SimulationState, dt: number): { id: string; relative: number } {
    const worst = { id: '', relative: 0 };
    // A valve that pops on a pressure acts when the step ends, so what matters
    // is how far from its mark that is: past it, or short if it was due.
    for (const [id, valve] of to.components.valves) {
      const trip = this.tripPoint(valve);
      if (!trip || !valve.sensed) continue;
      const past = (value: number): number => trip.rising ? value - trip.at : trip.at - value;
      if (past(valve.sensed.value) >= 0) continue;   // it was past before the step began
      const missed = past(this.sensedPressure(to, valve));
      const relative = (valve.due ? Math.abs(missed) : missed) / trip.at;
      if (relative > worst.relative) { worst.id = id; worst.relative = relative; }
    }
    for (const [id, ctl] of to.components.controllers ?? []) {
      if (ctl.planned === undefined || this.cannotMove(to, ctl)) continue;
      const loop = { ...ctl, saturationWarned: true };   // a look ahead: the loop itself is not moved
      this.updateController(to, loop, dt);
      const missed = Math.abs(this.stroke(loop, ctl.actual!, dt) - ctl.planned) / 2;
      const relative = missed * this.shareOfControlled(to, ctl, dt);
      if (relative > worst.relative) { worst.id = id; worst.relative = relative; }
    }
    return worst;
  }

  /** Seconds until the next relief valve lifts or reseats, or blowout panel
   *  lets go, at the rate its pressure is going. */
  nextEvent(state: SimulationState): { id: string; dt: number } {
    const next = { id: '', dt: Infinity };
    for (const [id, valve] of state.components.valves) {
      const dt = this.timeToTrip(state, valve);
      if (dt < next.dt) { next.id = id; next.dt = dt; }
    }
    return next;
  }

  private timeToTrip(state: SimulationState, valve: ValveState): number {
    const trip = this.tripPoint(valve);
    if (!trip || !valve.sensed || valve.sensed.rate === 0) return Infinity;
    const dt = (trip.at - this.sensedPressure(state, valve)) / valve.sensed.rate;
    return (valve.sensed.rate > 0) === trip.rising && dt > 0 ? dt : Infinity;
  }

  /** The pressure at which a relief valve or blowout panel next changes state
   *  by itself, and whether it is reached from below. */
  private tripPoint(valve: ValveState): { at: number; rising: boolean } | undefined {
    if (valve.blowout) return valve.blowoutOpen ? undefined : { at: valve.blowout.differential, rising: true };
    const relief = valve.relief;
    if (!relief || (relief.sticksOpen && valve.reliefOpen) || valve.powered === false || relief.controlMode === 'open' || relief.controlMode === 'closed') return undefined;
    return valve.reliefOpen ? { at: relief.setpoint * (1 - relief.blowdown), rising: false } : { at: relief.setpoint, rising: true };
  }

  /** The pressure a relief valve senses, or the difference across a panel. */
  private sensedPressure(state: SimulationState, valve: ValveState): number {
    const pressure = (nodeId: string): number => {
      const node = state.flowNodes.get(nodeId);
      if (!node) throw new Error(`[ControlSystem] '${valve.id}': cannot sense its pressure - node '${nodeId}' not found`);
      return node.fluid.pressure;
    };
    if (valve.blowout) return Math.abs(pressure(valve.blowout.fromNodeId) - pressure(valve.blowout.toNodeId));
    return pressure(valve.relief!.senseNodeId);
  }

  /** Where a relief valve or blowout panel gets to in dt from where it is. */
  private popStroke(valve: ValveState, dt: number): number {
    const most = dt / FULL_STROKE_SECONDS;
    const target = (valve.blowout ? valve.blowoutOpen : valve.reliefOpen) ? 1 : 0;
    return valve.position + Math.max(-most, Math.min(most, target - valve.position));
  }

  /** The end of a step: the valve is where the step took it, and sets off for
   *  wherever it has just been sent in the next. */
  private settleStroke(valve: ValveState, dt: number): void {
    valve.position = valve.planned ?? this.popStroke(valve, dt);
    valve.planned = undefined;
    valve.due = undefined;
  }

  /** Take the reading a step ended on. The rate is averaged over the time the
   *  valve strokes in: a step cut to a sliver says nothing about it. */
  private readSensed(state: SimulationState, valve: ValveState, dt: number): number {
    const value = this.sensedPressure(state, valve);
    const last = valve.sensed ?? { value, rate: 0 };
    const rate = last.rate + ((value - last.value) / dt - last.rate) * (1 - Math.exp(-dt / FULL_STROKE_SECONDS));
    valve.sensed = { value, rate };
    return value;
  }

  /** What the actuator out by one unit for dt does to what its loop controls,
   *  as a share of it: of the water in the node it watches (of its energy, for
   *  a heater), of the flow it holds, or of the reactor's power. */
  private shareOfControlled(state: SimulationState, ctl: ControllerState, dt: number): number {
    if (ctl.actuator.kind === 'control-rods') {
      return this.rodPowerGain(state.neutronics);
    }
    const flow = this.actuatorFlowGain(state, ctl);
    const { kind, targetId } = this.primaryLeaf(ctl.sensor)!;
    if (kind === 'connection-flow') return flow / Math.max(flow, Math.abs(this.readConnectionFlow(state, targetId, ctl.id)));
    if (kind === 'reactor-power') throw new Error(`[ControlSystem] '${ctl.id}': reactor power is controlled by rods, not a ${ctl.actuator.kind}`);
    const { fluid } = this.getNode(state, targetId, ctl.id, 'sensor');
    return flow * dt / (ctl.actuator.kind === 'heater-power' ? Math.abs(fluid.internalEnergy) : fluid.mass);
  }

  /** Fraction by which power jumps for each unit of rod travel: the prompt jump,
   *  worth/(beta - rho), short of prompt critical. */
  private rodPowerGain(n: SimulationState['neutronics']): number {
    return n.controlRodWorth / Math.max(n.delayedNeutronFraction, Math.abs(n.delayedNeutronFraction - n.reactivity));
  }

  /** How much the loop's error changes for each unit of power (fraction of
   *  nominal), at once: nothing, unless it reads reactor power. */
  private errorPerPower(state: SimulationState, ctl: ControllerState): number {
    const n = state.neutronics;
    const errorAt = (power: number): number => {
      const s = { ...state, neutronics: { ...n, power } };
      const over = this.readSensor(s, ctl) - this.readSetpoint(s, ctl);
      return ctl.invert ? over : -over;
    };
    return (errorAt(n.power + n.nominalPower) - errorAt(n.power));
  }

  /** No drive: a dead cabinet, a motor valve on a dead bus, or tripped rods. */
  private cannotMove(state: SimulationState, ctl: ControllerState): boolean {
    return ctl.powered === false ||
      (ctl.actuator.kind === 'valve-position' && state.components.valves.get(ctl.actuator.targetId)?.powered === false) ||
      (ctl.actuator.kind === 'control-rods' && state.neutronics.scrammed);
  }

  private actuatorPosition(state: SimulationState, ctl: ControllerState): number {
    return ctl.actuator.kind === 'control-rods' ? state.neutronics.controlRodPosition : ctl.actual ?? ctl.lastOutput;
  }

  /** Where the actuator gets to from `from` in dt. Rods are driven at a speed,
   *  everything else to a position. */
  private stroke(ctl: ControllerState, from: number, dt: number): number {
    const most = ctl.actuator.rateLimit * dt;
    if (ctl.actuator.kind === 'control-rods') {
      let move = (ctl.rodDemand ?? 0) * most;
      // an operator's demand is a place to stop at
      if (ctl.mode === 'manual') move = Math.sign(move) * Math.min(Math.abs(move), Math.abs((ctl.manualOutput ?? from) - from));
      return Math.max(ctl.actuator.min, Math.min(ctl.actuator.max, from + move));
    }
    return Math.max(from - most, Math.min(from + most, ctl.lastOutput));
  }

  applyConstraints(state: SimulationState, dt?: number): SimulationState {
    const controllers = state.components.controllers;
    const boronPending = state.neutronics.boronTargetPpm !== undefined &&
      (state.neutronics.boronPpm ?? 0) !== state.neutronics.boronTargetPpm;
    let hasRelief = false;
    let hasBlowout = false;
    for (const [, v] of state.components.valves) {
      if (v.relief) hasRelief = true;
      if (v.blowout) hasBlowout = true;
      if (hasRelief && hasBlowout) break;
    }
    if ((!controllers || controllers.size === 0) && !boronPending && !hasRelief && !hasBlowout) return state;
    if (dt === undefined || !(dt > 0)) return state;

    const newState = cloneSimulationState(state);
    newState.neutronics.controlRodSpeed = 0;

    if (hasRelief) {
      this.updateReliefValves(newState, dt);
    }
    if (hasBlowout) {
      this.updateBlowoutPanels(newState, dt);
    }

    // CVCS boration/dilution: the operator sets a target concentration and
    // the charging system slews toward it. Real plants change RCS boron at
    // a few ppm/min; we allow a brisk 0.5 ppm/s so it is playable at 1x.
    if (boronPending) {
      const n = newState.neutronics;
      const BORON_SLEW = 0.5; // ppm/s
      const current = n.boronPpm ?? 0;
      const target = n.boronTargetPpm ?? 0;
      const step = Math.max(-BORON_SLEW * dt, Math.min(BORON_SLEW * dt, target - current));
      n.boronPpm = current + step;
    }

    for (const [, loop] of newState.components.controllers ?? []) {
      if (loop.powered !== false) this.updateController(newState, loop, dt);
      // Rods are where the step took them, which is what its power came of.
      const reached = this.cannotMove(newState, loop) || (loop.actuator.kind === 'control-rods' && loop.planned !== undefined)
        ? loop.planned   // it moved through the step, and stops where that left it
        : this.stroke(loop, loop.planned !== undefined ? loop.actual! : this.actuatorPosition(newState, loop), dt);
      loop.planned = undefined;
      if (reached === undefined || (loop.actuator.kind === 'control-rods' && newState.neutronics.scrammed)) continue;
      loop.actual = reached;
      this.writeActuator(newState, loop, reached);
      if (loop.actuator.kind === 'control-rods') loop.lastOutput = reached;
    }
    return newState;
  }

  /**
   * Relief valves and PORVs: spring/pilot-actuated devices, not PI loops.
   * Pop fully open when the sensed pressure reaches the setpoint; stay open
   * (latched) until the pressure falls to setpoint*(1-blowdown), then reseat.
   * The disc strokes at a finite rate so the flow solver sees a continuous
   * resistance change rather than a step (a real safety valve pops in ~0.1 s;
   * we use a slightly gentler stroke, which matters only for the first
   * fraction of a second of each lift).
   */
  /**
   * Blowout panels and rupture discs: a plate that fails at a set DIFFERENTIAL
   * and stays failed.
   *
   * Three things separate this from the relief valves below. It senses the
   * difference across the two nodes it joins, not one node's absolute
   * pressure, so a panel in a wall between two compartments that pressurise
   * together correctly stays shut. It never reseats, because it tore. And it
   * opens on the dP in EITHER direction - a panel does not know which side its
   * designer expected the pressure on.
   *
   * It strokes over the same finite time as a relief valve, for the same
   * reason: the flow solver wants a continuous resistance change rather than a
   * step. A real panel goes in milliseconds, which is faster than this, but
   * the difference only shows in the first fraction of a second.
   */
  private updateBlowoutPanels(state: SimulationState, dt: number): void {
    for (const [, valve] of state.components.valves) {
      const blowout = valve.blowout;
      if (!blowout) continue;
      const dP = this.readSensed(state, valve, dt);
      if (!valve.blowoutOpen) {
        if (dP >= blowout.differential || valve.due) {
          valve.blowoutOpen = true;
          if (!state.pendingEvents) state.pendingEvents = [];
          state.pendingEvents.push({
            type: 'component-burst',
            message: `BLOWOUT PANEL: ${valve.id} let go at ` +
              `${(dP / 1e5).toFixed(2)} bar differential ` +
              `(rated ${(blowout.ratedDifferential / 1e5).toFixed(2)} bar, ` +
              `this one ${(blowout.differential / 1e5).toFixed(2)})`,
            data: {
              valveId: valve.id, differential: dP,
              ratedDifferential: blowout.ratedDifferential,
              scatter: blowout.scatter,
            },
          });
        }
      }
      this.settleStroke(valve, dt);
    }
  }

  private updateReliefValves(state: SimulationState, dt: number): void {
    for (const [, valve] of state.components.valves) {
      const relief = valve.relief;
      if (!relief) continue;
      const P = this.readSensed(state, valve, dt);

      let demandOpen: boolean;
      if (relief.sticksOpen && valve.reliefOpen) {
        demandOpen = true;   // jammed: neither pressure, switch nor lost power shuts it
      }
      // A PORV is held open by its solenoid: with no DC power it closes,
      // whatever the pressure or the operator's switch says. (Spring safety
      // valves are not loads and never carry the flag.)
      else if (valve.powered === false) {
        demandOpen = false;
      } else switch (relief.controlMode) {
        case 'open': demandOpen = true; break;
        case 'closed': demandOpen = false; break;
        default: {
          // One that was due acts now, a hair short of its mark or past it
          // (stepError holds the step to how far). Waiting for the rest would
          // take ever shorter steps towards it.
          if (valve.due) demandOpen = !(valve.reliefOpen ?? false);
          else if (P >= relief.setpoint) demandOpen = true;
          else if (P <= relief.setpoint * (1 - relief.blowdown)) demandOpen = false;
          else demandOpen = valve.reliefOpen ?? false; // between reseat and pop: hold latch
        }
      }
      if (demandOpen && !(valve.reliefOpen ?? false)) {
        valve.liftCount = (valve.liftCount ?? 0) + 1;
      }
      valve.reliefOpen = demandOpen;

      this.settleStroke(valve, dt);
    }
  }

  private updateController(state: SimulationState, ctl: ControllerState, dt: number): void {
    if (ctl.actuator.kind === 'control-rods') {
      this.updateRodController(state, ctl, dt);
      return;
    }

    const pv = this.readSensor(state, ctl);
    const setpoint = this.readSetpoint(state, ctl);
    // Positive error must always demand MORE output; invert flags
    // reverse-acting loops (spray on pressure, steam valve on upstream P).
    const error = this.lagged(ctl, 'error', ctl.invert ? pv - setpoint : setpoint - pv, dt);

    let output: number;
    if (ctl.mode === 'manual') {
      output = ctl.manualOutput ?? ctl.lastOutput;
      ctl.integral = undefined;   // the operator has the device; auto starts afresh from it
    } else {
      // Gains in output units: PI acts in flow units (kg/s) or watts, then
      // converts through the actuator flow gain.
      const gA = this.actuatorFlowGain(state, ctl);
      let kp: number;
      let ki: number;
      if (ctl.gains) {
        kp = ctl.gains.kp;
        ki = ctl.gains.ki;
      } else if (this.sensorKindOf(ctl) === 'connection-flow') {
        // A flow answers its actuator at once - the momentum solve is
        // implicit - so to the loop it is a STATIC gain, not an integrator. A
        // proportional term on a static process is positive feedback through
        // the loop's own lag. SIMC for a pure gain is integral-only,
        // Ki = 1/(gain*lambda): the flow closes on its setpoint as
        // exp(-t/lambda).
        const lambda = LAMBDA_DEFAULTS['connection-flow'] / Math.max(0.1, ctl.aggressiveness || 1);
        kp = 0;
        ki = 1 / (lambda * gA);
        ctl.lastAutoGains = { kp, ki };
      } else {
        const lambda = (LAMBDA_DEFAULTS[this.sensorKindOf(ctl)] ?? 30) / Math.max(0.1, ctl.aggressiveness || 1);
        const kPrime = this.processIntegratingGain(state, ctl);
        // SIMC for an integrating process: Kc = 1/(k'·λ), Ti = 4λ
        const kpFlow = 1 / (kPrime * lambda);
        const kiFlow = kpFlow / (4 * lambda);
        kp = kpFlow / gA;
        ki = kiFlow / gA;
        ctl.lastAutoGains = { kp, ki };
      }

      // Going to automatic takes the actuator as it finds it.
      const proportional = kp * error.now;
      let integral = ctl.integral ?? (ctl.actual ?? ctl.lastOutput) - proportional;

      // Feedforward (three-element): follow changes in the measured
      // feedforward flow, converted to actuator units. Only the CHANGE is
      // used, so an imperfect gA cancels out at steady state (the PI trim
      // owns the DC value).
      if (ctl.feedforward) {
        const ff = this.lagged(ctl, 'feedforward', this.readConnectionFlow(state, ctl.feedforward.targetId, ctl.id), dt);
        integral += (ff.now - ff.before) / gA;
      }

      // The integral keeps to the loop's band, and to the speed the device
      // can follow it at.
      const most = ctl.actuator.rateLimit * dt;
      integral += Math.max(-most, Math.min(most, ki * error.integral));
      integral = Math.max(ctl.actuator.min, Math.min(ctl.actuator.max, integral));
      ctl.integral = integral;
      output = proportional + integral;
    }

    // actuator.min/max is the LOOP's authority band - how far the controller
    // may drive the device on its own (a governor trim held to 0.05-0.45).
    // An operator in manual is not the loop: the device goes wherever the
    // device itself can go. Clamping manual into the band silently kept a
    // "shut" governor 5% open behind every blackout scenario.
    const [lo, hi] = ctl.mode === 'manual' ? this.deviceRange(state, ctl) : [ctl.actuator.min, ctl.actuator.max];
    output = Math.max(lo, Math.min(hi, output));

    this.checkAuthority(ctl, output, error.now, lo, hi, dt);

    ctl.lastOutput = output;
    ctl.lastError = error.now;
  }

  /**
   * A measurement as the loop has it: through a first-order lag, which is the
   * transmitter's and the filter's in a real cabinet. A loop that scans acts on
   * average half a scan late, so that is the lag, and the loop keeps the phase
   * and the smoothing of the scan it stands for without the plant having to
   * stop at every one. Solved exactly for a measurement that moves in a
   * straight line over dt, so a step much longer than the lag is as good as a
   * short one.
   */
  private lagged(ctl: ControllerState, name: string, measured: number, dt: number): { before: number; now: number; integral: number } {
    const lag = (ctl.scanPeriod ?? DEFAULT_SCAN_PERIOD) / 2;
    const last = ctl.signals?.[name] ?? { measured, lagged: measured };
    const behind = lag * (measured - last.measured) / dt;   // how far a steady ramp leaves it
    const now = measured - behind + (last.lagged - last.measured + behind) * Math.exp(-dt / lag);
    ctl.signals = { ...ctl.signals, [name]: { measured, lagged: now } };
    return {
      before: last.lagged, now,
      integral: (last.measured + measured) / 2 * dt - lag * (now - last.lagged),
    };
  }

  /**
   * A LOOP AT ITS LIMIT IS A SIZING PROBLEM, NOT A TUNING PROBLEM - SAY SO.
   *
   * When a loop is pinned at an authority limit and the error still demands
   * more, the plant has no control over that variable at all: no gain, no
   * scan rate and no amount of retuning will move it, because the device is
   * already doing everything it can. The model will go on integrating a
   * perfectly self-consistent plant in which the quantity simply runs away,
   * and the symptom surfaces somewhere else entirely, generally as a slow
   * inventory migration that empties one node and floods another until
   * something downstream fails. By then the failing component looks like the
   * defect and the real one is several nodes upstream, so this is worth a
   * loud warning at the moment authority is lost rather than a post-mortem.
   *
   * It found exactly that: five feedwater-heater level loops whose drain
   * valves went fully open within a minute and stayed there, because the
   * drains could not pass the condensing flow. The shells flooded, their
   * inventory came out of the condenser, and a condensate pump at the far end
   * of the plant eventually lost suction and drained. Two separate sessions
   * read that pump as the defect, and the perturbation that decided WHEN it
   * happened - a fraction of a percent of initial inventory - made the whole
   * thing look chaotic rather than simply mis-sized.
   *
   * NO THRESHOLD ON THE ERROR. A valve legitimately sits wide open at the
   * design point with a near-zero error, and picking an epsilon to tell that
   * apart would be a magic number per sensor kind. Instead the test is
   * whether the error is GROWING at the limit: |error| is compared against
   * what it was when this run of saturation began, so a loop that is pinned
   * but closing on its setpoint says nothing - and neither does one that is
   * pinned and merely STUCK, which is the ordinary state of every one-sided
   * device sitting at its rest position.
   *
   * THE WINDOW IS THE LOOP'S OWN LAMBDA, not an invented duration: lambda is
   * the closed-loop time constant its gains were derived from, so a loop that
   * has made no progress in AUTHORITY_LAMBDAS of them is not slow, it is
   * stuck. Manual mode is exempt - an operator holding a device at a stop is
   * an operator's decision, not a loss of authority.
   */
  private checkAuthority(
    ctl: ControllerState, output: number, error: number, lo: number, hi: number, dt: number,
  ): void {
    const atHigh = output >= hi && error > 0;
    const atLow = output <= lo && error < 0;
    if (ctl.mode === 'manual' || !(atHigh || atLow)) {
      ctl.saturatedFor = 0;
      ctl.saturationStartError = undefined;
      ctl.saturationWarned = false;
      return;
    }

    if (ctl.saturationStartError === undefined) ctl.saturationStartError = Math.abs(error);
    ctl.saturatedFor = (ctl.saturatedFor ?? 0) + dt;

    const lambda = (LAMBDA_DEFAULTS[this.sensorKindOf(ctl)] ?? 30) / Math.max(0.1, ctl.aggressiveness || 1);
    if (ctl.saturationWarned || ctl.saturatedFor < AUTHORITY_LAMBDAS * lambda) return;
    // STUCK BUT STABLE IS NOT A RUNAWAY, so the error must be GROWING, not
    // merely failing to shrink. A one-sided device at its rest position is
    // the ordinary state of half the plant - a bypass shut with pressure
    // under its setpoint, a makeup valve shut at normal level - and its error
    // sits wherever the rest of the plant puts it, constant and harmless,
    // with nothing trying to shrink it. Accepting 'not shrinking' reported
    // every one of those: on the Xe-100 it flagged the turbine bypass, shut
    // and correct, beside the five drain loops that were genuinely failing.
    // The failing ones grew their error by 5-8x inside the window; the bypass
    // grew it by float noise, so the test is a FACTOR, not strict growth.
    //
    // THE ONE CHOSEN NUMBER IN THIS CHECK. It is at least dimensionless, so
    // it needs no per-sensor-kind units and no knowledge of the plant - "the
    // error has doubled while the device sat at its stop" means the same
    // thing for a level in metres, a pressure in pascals and a temperature in
    // kelvin. Everything else here is derived: the window from the loop's own
    // lambda, the comparison from its own error at the start of the run.
    if (Math.abs(error) <= AUTHORITY_ERROR_GROWTH * ctl.saturationStartError) return;

    ctl.saturationWarned = true;
    const limit = atHigh ? `MAXIMUM (${hi})` : `MINIMUM (${lo})`;
    console.warn(
      `[ControlSystem] LOSS OF AUTHORITY: '${ctl.id}' has been at its ${limit} for ` +
      `${ctl.saturatedFor.toFixed(0)} s (${AUTHORITY_LAMBDAS} x its ${lambda.toFixed(0)} s lambda) ` +
      `and its error is GROWING: |e| ${Math.abs(error).toExponential(2)} now against ` +
      `${ctl.saturationStartError.toExponential(2)} when it hit the limit. ` +
      `Its ${ctl.actuator.kind} on '${'targetId' in ctl.actuator ? ctl.actuator.targetId : '?'}' ` +
      `cannot hold ${this.sensorKindOf(ctl)} at setpoint, so this variable is UNCONTROLLED. ` +
      `This is a SIZING problem, not a tuning problem - the device, the line it sits in, or the ` +
      `driving head is too small for the duty. Expect the error to run away from here, and the ` +
      `visible failure to appear downstream of it.`
    );
  }

  /**
   * Reactor power control via rods. Rod position is already the integral of
   * rod velocity and the core self-stabilizes through Doppler, so this is a
   * speed-limited proportional velocity law, not a PI: full rod speed at
   * ROD_ERROR_BAND power error, dead band against dithering. Blocked while
   * scrammed (safety systems outrank the controller).
   */
  private updateRodController(state: SimulationState, ctl: ControllerState, dt: number): void {
    const n = state.neutronics;
    if (!n.coreId || n.nominalPower <= 0) {
      throw new Error(`[ControlSystem] '${ctl.id}': control-rods actuator but no core/neutronics present`);
    }
    if (n.scrammed) {
      // Track the scrammed rod position so recovery is bumpless
      ctl.lastOutput = n.controlRodPosition;
      ctl.lastError = 0;
      ctl.signals = undefined;
      ctl.rodDemand = 0;
      return;
    }

    const bands = ROD_BANDS[this.sensorKindOf(ctl)];
    if (!bands) {
      throw new Error(
        `[ControlSystem] '${ctl.id}': control-rods actuator has no proportional band for ` +
        `sensor kind '${this.sensorKindOf(ctl)}' (supported: ${Object.keys(ROD_BANDS).join(', ')})`
      );
    }
    const pv = this.readSensor(state, ctl);
    const setpoint = this.readSetpoint(state, ctl);
    const error = this.lagged(ctl, 'error', ctl.invert ? pv - setpoint : setpoint - pv, dt);

    // Lead (rate) compensation, as in a real rod controller's lead-lag: act
    // on the PROJECTED error ~40 s ahead. Against the loop's transport delay,
    // raw proportional action keeps driving rods while the error is already
    // closing, over-inserts by whole dollars, and limit-cycles the plant
    // between power bursts and shutdowns.
    const LEAD_SECONDS = 40;

    // Power answers the rods at once (the prompt jump), so how fast the error
    // and the power are changing depends on how fast the rods are asked to go.
    // The demand is solved together with that answer. Read off the rate that
    // the last demand gave, it swings from full in to full out at every step
    // longer than the few milliseconds the loop closes in. What is measured is
    // split into what the rods did and what everything else did, both through
    // the same lag; only the rods' part follows the demand.
    const power = this.lagged(ctl, 'power', n.power / n.nominalPower, dt);
    const rods = this.lagged(ctl, 'rods', n.controlRodPosition, dt);
    const rodsMoved = (rods.now - rods.before) / dt;
    const powerPerRod = this.rodPowerGain(n) * n.power / n.nominalPower;
    const errorPerRod = this.errorPerPower(state, ctl) * powerPerRod;
    const errorRate = (error.now - error.before) / dt - errorPerRod * rodsMoved;
    const powerRate = (power.now - power.before) / dt - powerPerRod * rodsMoved;
    // Rod-withdrawal permissive: never withdraw above the power limit
    // (default rated power). A temperature-mode controller has no intrinsic
    // power ceiling - with a strong SG, T_cold barely depends on power, so
    // chasing a T setpoint would ratchet power indefinitely.
    const atPowerLimit = n.power >= (ctl.powerLimit ?? 1.0) * n.nominalPower;

    /** What the controller asks for (fraction of full speed) of a plant whose
     *  rods are moving at `moving` of it. */
    const asks = (moving: number): number => {
      const speed = moving * ctl.actuator.rateLimit;
      const lead = LEAD_SECONDS * (errorRate + errorPerRod * speed);
      const errProjected = error.now + Math.max(-2 * bands.band, Math.min(2 * bands.band, lead));
      if (Math.abs(errProjected) <= bands.deadband) return 0;
      const demand = Math.max(-1, Math.min(1, errProjected / bands.band));
      // Withdrawal inhibit on short reactor period (real RODC feature): near
      // zero power there is no thermal feedback, so continued withdrawal
      // accumulates reactivity that later overshoots violently. If power is
      // already rising with a period under ~20 s, further withdrawal waits for
      // the thermal feedback to catch up. Insertion is never inhibited.
      const perSecond = (powerRate + powerPerRod * speed) / Math.max(n.power / n.nominalPower, 1e-6);
      return demand > 0 && (atPowerLimit || perSecond > 0.05) ? 0 : demand;
    };

    let velocityDemand: number;
    if (ctl.mode === 'manual') {
      velocityDemand = Math.sign((ctl.manualOutput ?? n.controlRodPosition) - n.controlRodPosition);
    } else {
      // The faster the rods go the less is asked of them, so the two meet at
      // one speed. Where the ask drops to nothing (the deadband's edge, the
      // period limit) that is the speed which holds the plant at the edge.
      let lo = -1, hi = 1;
      for (let i = 0; i < 50; i++) {
        const mid = (lo + hi) / 2;
        if (asks(mid) > mid) lo = mid; else hi = mid;
      }
      velocityDemand = (lo + hi) / 2;
    }

    ctl.rodDemand = velocityDemand;
    ctl.lastError = error.now;
  }

  // ==========================================================================
  // Sensors
  // ==========================================================================

  private evaluateSignal(state: SimulationState, sig: ControllerSignal, ctl: ControllerState): number {
    return evaluateControllerSignal(state, sig, ctl.id);
  }

  /**
   * The signal an expression is TUNED against: its first leaf, in written
   * order. Lambda and the process gain are per sensor kind, and a composite
   * has no single kind - so the convention is that the first signal named is
   * the one the loop is really about (the trim in a three-element scheme, the
   * level in a level/flow cascade). Anything exotic enough for that to be
   * wrong should carry explicit `gains`.
   */
  private primaryLeaf(sig: ControllerSignal): { kind: ControllerSensorKind; targetId: string } | null {
    const op = (sig as { op?: string }).op ?? 'signal';
    if (op === 'signal') return sig as { kind: ControllerSensorKind; targetId: string };
    if (op === 'const') return null;
    if (op === 'scale') return this.primaryLeaf((sig as { input: ControllerSignal }).input);
    for (const i of (sig as { inputs: ControllerSignal[] }).inputs ?? []) {
      const leaf = this.primaryLeaf(i);
      if (leaf) return leaf;
    }
    return null;
  }

  /** The measurement's tuning kind, or a loud error if it has no signal in it. */
  private sensorKindOf(ctl: ControllerState): ControllerSensorKind {
    const leaf = this.primaryLeaf(ctl.sensor);
    if (!leaf) {
      throw new Error(
        `[ControlSystem] '${ctl.id}': the measurement is made only of constants - ` +
        `there is nothing for the loop to follow.`);
    }
    return leaf.kind;
  }

  /** The setpoint, whether written as a number or as an expression. */
  private readSetpoint(state: SimulationState, ctl: ControllerState): number {
    return typeof ctl.setpoint === 'number'
      ? ctl.setpoint
      : this.evaluateSignal(state, ctl.setpoint, ctl);
  }

  private readSensor(state: SimulationState, ctl: ControllerState): number {
    return this.evaluateSignal(state, ctl.sensor, ctl);
  }

  private readConnectionFlow(state: SimulationState, connId: string, ctlId: string): number {
    return readConnectionFlow(state, connId, ctlId);
  }

  private getNode(state: SimulationState, nodeId: string, ctlId: string, role: string): FlowNode {
    return getNode(state, nodeId, ctlId, role);
  }

  // ==========================================================================
  // Auto-gain ingredients
  // ==========================================================================

  /**
   * Integrating-process gain k' = d(dy/dt)/d(q): sensor-units per second per
   * (kg/s of net flow, or W for heater actuators). Read from the live state.
   */
  private processIntegratingGain(state: SimulationState, ctl: ControllerState): number {
    // Tuned against the measurement's primary signal - see primaryLeaf.
    const { kind, targetId } = this.primaryLeaf(ctl.sensor) ?? { kind: 'node-level' as const, targetId: '' };
    const heater = ctl.actuator.kind === 'heater-power';

    switch (kind) {
      case 'node-level': {
        // dLevel/dt = q/(rho_liq * A_surface)
        const node = this.getNode(state, targetId, ctl.id, 'sensor');
        const height = node.height && node.height > 0 ? node.height : Math.cbrt(node.volume);
        const area = node.volume / height;
        return 1 / (nodeLiquidDensity(node) * area);
      }
      case 'node-pressure': {
        const node = this.getNode(state, targetId, ctl.id, 'sensor');
        if (heater) {
          // Two-phase node on the saturation line: dP/dt = Q * (dP_sat/dT) / (m*c_eff).
          // c_eff ~ 6 kJ/kg-K (saturated-liquid c_p scale); factor-of-2 error
          // in c_eff only shifts lambda, which the SIMC margins absorb.
          const T = node.fluid.temperature;
          const dPsat_dT = (coolantOf(node).saturationPressure(T + 0.5) - coolantOf(node).saturationPressure(T - 0.5));
          const cEff = 6000;
          return Math.max(1e-12, dPsat_dT) / (node.fluid.mass * cEff);
        }
        // Flow actuator: dP/dt = q*K/(rho*V) - the same compliance concept the
        // pressure solver uses. Vapor: K = gamma*P; two-phase: ~P_sat = P.
        const K = node.fluid.phase === 'vapor' ? 1.3 * node.fluid.pressure : node.fluid.pressure;
        const rho = node.fluid.mass / node.volume;
        return K / (rho * node.volume);
      }
      case 'node-temperature': {
        const node = this.getNode(state, targetId, ctl.id, 'sensor');
        const cEff = 5000; // J/kg-K, liquid water scale
        // Heater actuators are in watts: dT/dt = Q/(m*c).
        if (heater) return 1 / (node.fluid.mass * cEff);
        // Flow actuators are in kg/s, so the kg must be converted to watts
        // before dividing by the node's heat capacity - without this the
        // computed kp comes out ~6 orders of magnitude too hot and the PI
        // degenerates into a slew-limited bang-bang driven by the error
        // DERIVATIVE (feed slams to full while the steam is still 170 K too
        // cold, merely because it is warming). A kg of injected stream moves
        // the node's energy by an enthalpy-difference scale ~2 MJ/kg
        // (feedwater into superheated steam: sensible + latent). A factor-2
        // error here only shifts lambda, which the SIMC margins absorb -
        // the same tolerance the node-pressure template leans on.
        const H_SCALE = 2e6; // J/kg
        return H_SCALE / (node.fluid.mass * cEff);
      }
      // 'connection-flow' is not here: a flow is a static gain, not an
      // integrator, and is tuned integral-only in updateController.
      case 'otsg-outlet-temperature': {
        // Feed the boiler has not evaporated yet absorbs latent heat that
        // would otherwise have superheated the steam, so an excess dW of feed
        // diverts dW*h_fg away from the superheat section. That section's own
        // heat capacity turns the diverted power into a temperature rate:
        //
        //     d(T_out)/dt = dW * h_fg / (m3 * cp_steam)
        //
        // which is the same shape as the node-temperature template above - an
        // enthalpy scale per kg of feed over the heat capacity it acts on -
        // but on the section whose outlet is being measured rather than on
        // the whole tube.
        //
        // c_p comes off the section's own isobar where there is one, so it is
        // the real property rather than a scale; the constant below is only
        // reached when there is no superheat section at all.
        //
        // BUT THE STEAM'S OWN MASS IS NOT WHAT RESISTS THE CHANGE. The outlet
        // temperature is not a free state - it is the last point of a stream
        // MARCHED OVER THE METAL (marchSteamStreams walks pin.zoneTemps), so
        // moving the outlet means moving the wall it is marched over, and the
        // heat capacity that has to be shifted is the metal's. The tube metal
        // under the superheat section outweighs the steam standing in it by
        // one to two orders of magnitude - on the Xe-100 about 29 t of Alloy
        // 800H per bundle against a few tens of kilograms of steam - so using
        // the steam alone overstated this process gain by that same factor,
        // and SIMC's Kc = 1/(k'*lambda) then made the controller that much too
        // gentle. Measured: the model's k' claimed 9 K/s per kg/s of feed
        // where the plant delivered about 0.005, and the Xe-100's feed loop
        // took eighty minutes of plant time to retrim its steam temperature
        // after the operating point moved, at 2 K per 200 s against a
        // 38 K error, with its output nowhere near a rate limit.
        //
        // So the denominator is the SERIES heat capacity the outlet sits
        // behind: the steam's, plus the metal's under the same section. Both,
        // not the larger - they are in series along the same heat path, and at
        // the two extremes (a bundle with heavy tubes, a bundle with almost
        // none) the sum reduces to whichever is real.
        const node = this.getNode(state, targetId, ctl.id, 'sensor');
        const { ev } = evaluateOtsgSections(state, targetId, node);
        const hfg = Math.max(1, ev.sat.h_g - ev.sat.h_f);
        const iso = ev.steamIsobar;
        let cp = 2500;   // J/kg-K, superheated steam scale - the same kind of
                         // stand-in as cEff above, used only with no isobar
        if (iso && iso.T.length > 1) {
          let j = 0;
          while (j + 2 < iso.T.length && iso.T[j + 1] < ev.sections[2].T) j++;
          const slope = (iso.h[j + 1] - iso.h[j]) / Math.max(1e-9, iso.T[j + 1] - iso.T[j]);
          if (slope > 0) cp = slope;
        }
        // The superheat section's mass when it has one. With no superheat
        // section the outlet reads saturation and feed flow barely moves it,
        // so the tube's whole inventory is the honest scale: it keeps the gain
        // finite and the loop tunable through a transient that loses
        // superheat, instead of dividing by a vanishing mass.
        const hasSuperheat = ev.sections[2].mass > 0;
        const mass = hasSuperheat ? ev.sections[2].mass : node.fluid.mass;
        if (!(mass > 0)) {
          throw new Error(
            `[ControlSystem] '${ctl.id}': tube '${targetId}' holds no water, so its steam ` +
            `outlet temperature has no heat capacity to respond with.`);
        }
        // The metal under the same span. With a superheat section that is the
        // zones it covers, by overlap; with none it is the whole bundle, to
        // match the inventory fallback above rather than collapsing to zero
        // just as the water term falls back to its widest scale.
        const zones = otsgMetalZones(state, node);
        let CMetal = 0;
        if (zones.length > 0) {
          if (hasSuperheat) {
            const ov = otsgZoneOverlaps([
              ev.sections[0].lengthFrac, ev.sections[1].lengthFrac, ev.sections[2].lengthFrac,
            ], zones.length);
            for (let k = 0; k < zones.length; k++) {
              // Overlaps are lengths on the normalised axis and a zone is
              // 1/nZones of it, so this is the zone's share under section 3.
              CMetal += nodeHeatCapacity(zones[k]) * ov[k][2] * zones.length;
            }
          } else {
            for (const z of zones) CMetal += nodeHeatCapacity(z);
          }
        }
        return hfg / (mass * cp + CMetal);
      }
      case 'otsg-superheat-fraction': {
        // A kilogram of feed the boiler is not evaporating accumulates as
        // liquid, and at fixed tube volume that liquid displaces steam - so
        // the boundaries move at d(fraction)/dt = W * v_liquid / V_tube. The
        // gain is a property of the bundle, not a constant: a big bundle
        // swallows the same excess feed with a proportionally smaller shift.
        const node = this.getNode(state, targetId, ctl.id, 'sensor');
        return 1 / (nodeLiquidDensity(node) * node.volume);
      }
      default:
        throw new Error(`[ControlSystem] '${ctl.id}': no gain template for sensor kind '${kind}'`);
    }
  }

  /**
   * Actuator flow gain gA = d(flow)/d(output), estimated from the current
   * operating point (this is what makes the loop self gain-scheduling).
   * Heater actuators are already in watts (gA = 1).
   */
  private actuatorFlowGain(state: SimulationState, ctl: ControllerState): number {
    const { kind, targetId } = ctl.actuator;
    switch (kind) {
      case 'heater-power':
        return 1;
      case 'pump-speed': {
        const pump = state.components.pumps.get(targetId);
        if (!pump) throw new Error(`[ControlSystem] '${ctl.id}': pump '${targetId}' not found`);
        // Flow follows speed whatever the pressure
        if (pump.pumpType === 'positive') return (1 + PD_SLIP) * pump.ratedFlow;
        const paths = pumpDischargePaths(pump);
        const live = Math.abs(paths.reduce(
          (sum, path) => sum + this.readConnectionFlow(state, path, ctl.id), 0));
        // A three-element loop is tuned at the point it is making for: the
        // flow it has to match, at its own estimate of the steady speed. The
        // flow of the moment is what the loop is moving, and near deadhead
        // the slope changes a hundredfold with it: with a level still metres
        // off, kp*error then swings with the feed and drives it, 0 to
        // 190 kg/s and back every 3 s on a PWR.
        const steady = ctl.feedforward && ctl.integral !== undefined;
        const flow = steady ? Math.abs(this.readConnectionFlow(state, ctl.feedforward!.targetId, ctl.id)) : live;
        // Floor at a fraction of rated so the loop keeps moving while flow
        // is still establishing (below the deadhead speed nothing flows and
        // the true gain is zero).
        const floor = pump.ratedFlow * 0.3;
        const s = steady ? ctl.integral! : pump.effectiveSpeed;
        if (!(flow > 0) || !(s > 0)) return floor;
        // The pump curve H = Hr(1.25 s^2 - 0.25 q^2) meets a system curve
        // h0 + c q^2 (static head plus friction). Differentiating the
        // balance at the operating point, the friction coefficient drops
        // out and
        //     dQ/ds = Q s / (s^2 - s0^2),   s0^2 = h0 / 1.25
        // with s0 the DEADHEAD speed - where the shutoff head just equals
        // the static head. No static head gives the affinity law Q/s; a
        // feed pump lifting into a boiler runs a little above s0 and its
        // flow is several times more sensitive than that (the Xe-100 pump:
        // deadhead at 0.48, 60 kg/s at 0.575, 300 kg/s per unit speed where
        // affinity says 105 - a loop tuned on the affinity figure rang
        // between its rate limits). Friction cannot be negative, so the
        // gain is at most the no-friction value 5 s Qr^2 / Q.
        // Of several discharge lines, the one carrying the most flow - the
        // same choice pumpStaticHead makes at every branch further down.
        const conn = state.flowConnections
          .filter(c => paths.includes(c.id))
          .reduce<SimulationState['flowConnections'][number] | undefined>(
            (best, c) => !best || c.massFlowRate > best.massFlowRate ? c : best, undefined);
        if (!conn) throw new Error(`[ControlSystem] '${ctl.id}': pump '${targetId}' has no discharge connection '${pump.connectedFlowPath}'`);
        const pumpNode = this.getNode(state, conn.fromNodeId, ctl.id, 'pump');
        const rho = pumpNode.fluid.phase === 'liquid'
          ? nodeLiquidDensity(pumpNode) : pumpNode.fluid.mass / pumpNode.volume;
        const h0 = this.pumpStaticHead(state, conn, pumpNode, rho) / (rho * 9.81 * pump.ratedHead);
        // (That is without limit as the pump's own flow goes to nothing, as
        // behind a check valve that has just shut: a loop with no gain left to
        // move on, and steps of a millisecond to follow it. The flow a
        // three-element loop is to match is not the pump's, and limiting the
        // gain there has a PWR's feed overshoot as it starts)
        const frictionless = 5 * s * pump.ratedFlow * pump.ratedFlow / (steady ? flow : Math.max(flow, floor));
        const margin = s * s - h0 / 1.25;
        const gain = margin > 0 ? Math.min(frictionless, flow * s / margin) : frictionless;
        return Math.max(floor, gain);
      }
      case 'valve-position': {
        const valve = state.components.valves.get(targetId);
        if (!valve) throw new Error(`[ControlSystem] '${ctl.id}': valve '${targetId}' not found`);
        const flow = Math.abs(this.readConnectionFlow(state, valve.connectedFlowPath, ctl.id));
        // K_eff ~ K/pos^2 makes flow ~linear in position at fixed dP.
        // Floor keeps the controller moving while the valve is nearly closed
        // with no flow yet (it simply opens at a bounded rate until flow
        // establishes and the estimate takes over).
        return Math.max(10, flow / Math.max(0.05, valve.position));
      }
      case 'governor-valve': {
        const node = this.getNode(state, targetId, ctl.id, 'actuator');
        const gv = node.governorValve ?? 1;
        let inflow = 0;
        for (const conn of state.flowConnections) {
          if (conn.toNodeId === targetId) inflow += Math.max(0, conn.massFlowRate);
          if (conn.fromNodeId === targetId) inflow += Math.max(0, -conn.massFlowRate);
        }
        return Math.max(10, inflow / Math.max(0.05, gv));
      }
      default:
        throw new Error(`[ControlSystem] '${ctl.id}': unknown actuator kind '${kind}'`);
    }
  }

  /**
   * The static head a pump works against (Pa): the pressure it must make
   * before anything flows. Followed downstream from the pump's discharge
   * through liquid-full nodes - which pass a pressure change straight on -
   * to the first node that can take the flow up without its pressure
   * answering within a scan: one with a vapour space. The lift along the way is
   * static head too. A pump further along the train helps: a casing full of
   * water only passes on what this pump makes, so its suction pressure is no
   * load of its own, and its shutoff head comes off the total - which can leave
   * less than nothing. (Taken as the load, a condensate pump's gain came out
   * ten times too high and inverse to the flow of the moment, and the pump
   * hunted on it as soon as it left full speed.) At a
   * branch the path is the line carrying the most flow. A path that comes
   * back to a node it has visited is a closed liquid loop, where the pump's
   * whole head is friction and there is no static head at all.
   */
  private pumpStaticHead(
    state: SimulationState,
    discharge: SimulationState['flowConnections'][number],
    pumpNode: FlowNode,
    rho: number,
  ): number {
    const pumpAt = new Map<string, PumpState>();
    for (const [, p] of state.components.pumps) {
      const c = state.flowConnections.find(x => x.id === p.connectedFlowPath);
      if (c) pumpAt.set(c.fromNodeId, p);
    }
    const visited = new Set<string>([pumpNode.id]);
    let lift = rho * 9.81 * (discharge.elevation || 0);
    let nodeId = discharge.toNodeId;
    for (;;) {
      if (visited.has(nodeId)) return 0;
      visited.add(nodeId);
      const node = state.flowNodes.get(nodeId);
      if (!node) throw new Error(`[ControlSystem] flow node '${nodeId}' not found downstream of pump node '${pumpNode.id}'`);
      // (Gas in a full node has only the room it squeezes the water aside for,
      // and gives about as little as the water does. Counted as a vapour space,
      // 1e-20 mol of hydrogen in a feed pump put a condensate pump's gain out
      // by five.)
      const takesUpFlow = node.fluid.phase !== 'liquid';
      // Onward along the line carrying the most flow out of this node
      let next: { id: string; dz: number } | undefined;
      let most = 0;
      if (!takesUpFlow) {
        for (const c of state.flowConnections) {
          const out = c.fromNodeId === nodeId ? c.massFlowRate : c.toNodeId === nodeId ? -c.massFlowRate : 0;
          if (out > most) {
            most = out;
            const forward = c.fromNodeId === nodeId;
            next = { id: forward ? c.toNodeId : c.fromNodeId, dz: forward ? (c.elevation || 0) : -(c.elevation || 0) };
          }
        }
      }
      // A liquid-full node with nothing leaving it is the end of the line:
      // its pressure is what the pump is holding.
      if (!next) return node.fluid.pressure - pumpNode.fluid.pressure + lift;
      const helper = pumpAt.get(nodeId);
      if (helper) lift -= nodeLiquidDensity(node) * 9.81 * helper.ratedHead * pumpShutoffFraction(helper);
      lift += rho * 9.81 * next.dz;
      nodeId = next.id;
    }
  }

  // ==========================================================================
  // Actuators
  // ==========================================================================

  /** The physical travel of the device an actuator drives, independent of
   *  any controller's authority band: a valve, pump speed, governor or rod
   *  bank runs 0..1; a heater 0 to its rated capacity. */
  private deviceRange(state: SimulationState, ctl: ControllerState): [number, number] {
    switch (ctl.actuator.kind) {
      case 'valve-position':
      case 'pump-speed':
      case 'governor-valve':
      case 'control-rods':
        return [0, 1];
      case 'heater-power':
        return [0, this.getNode(state, ctl.actuator.targetId, ctl.id, 'actuator').heaterCapacity ?? Infinity];
      default:
        throw new Error(`[ControlSystem] '${ctl.id}': unknown actuator kind '${ctl.actuator.kind}'`);
    }
  }

  private writeActuator(state: SimulationState, ctl: ControllerState, output: number): void {
    const { kind, targetId } = ctl.actuator;
    switch (kind) {
      case 'valve-position': {
        const valve = state.components.valves.get(targetId);
        if (!valve) throw new Error(`[ControlSystem] '${ctl.id}': valve '${targetId}' not found`);
        valve.position = output;
        return;
      }
      case 'pump-speed': {
        const pump = state.components.pumps.get(targetId);
        if (!pump) throw new Error(`[ControlSystem] '${ctl.id}': pump '${targetId}' not found`);
        pump.speed = output;
        return;
      }
      case 'governor-valve': {
        const node = this.getNode(state, targetId, ctl.id, 'actuator');
        node.governorValve = output;
        return;
      }
      case 'heater-power': {
        const node = this.getNode(state, targetId, ctl.id, 'actuator');
        const cap = node.heaterCapacity ?? ctl.actuator.max;
        node.heaterPower = Math.min(output, cap);
        return;
      }
      case 'control-rods':
        state.neutronics.controlRodPosition = output;
        return;
      default:
        throw new Error(`[ControlSystem] '${ctl.id}': unknown actuator kind '${kind}'`);
    }
  }
}

/**
 * Liquid level (m above node bottom) of a flow node, accounting for internal
 * obstructions. Vapor nodes read 0; liquid-full nodes read the node height.
 * Shared with the steady-state detector and (later) UI display.
 */
/**
 * A measurement expression as readable text, for logs and for the UI.
 *
 * Anything that displays a controller has to cope with a setpoint that is no
 * longer necessarily a number and a sensor that is no longer necessarily a
 * leaf - `${sp.toFixed(1)} kg/s` on an expression is a TypeError, and in a
 * render loop that takes the whole frame down with it.
 */
export function describeControllerSignal(sig: ControllerSignal | number | undefined): string {
  if (sig === undefined) return '-';
  if (typeof sig === 'number') return String(sig);
  const op = (sig as { op?: string }).op ?? 'signal';
  switch (op) {
    case 'signal': {
      const leaf = sig as { kind: string; targetId: string };
      return leaf.targetId ? `${leaf.kind}(${leaf.targetId})` : leaf.kind;
    }
    case 'const':
      return String((sig as { value: number }).value);
    case 'scale': {
      const n = sig as { input: ControllerSignal; factor: number; offset?: number };
      const body = `${n.factor}x ${describeControllerSignal(n.input)}`;
      return n.offset ? `(${body} ${n.offset > 0 ? '+' : '-'} ${Math.abs(n.offset)})` : body;
    }
    default: {
      const n = sig as { inputs?: ControllerSignal[] };
      return `${op}(${(n.inputs ?? []).map(describeControllerSignal).join(', ')})`;
    }
  }
}

/** The signal a measurement is really about - its first leaf. Exported for
 *  displays that want to label a composite by what it follows. */
export function primaryControllerSignal(
  sig: ControllerSignal | undefined
): { kind: ControllerSensorKind; targetId: string } | undefined {
  if (!sig) return undefined;
  const op = (sig as { op?: string }).op ?? 'signal';
  if (op === 'signal') return sig as { kind: ControllerSensorKind; targetId: string };
  if (op === 'const') return undefined;
  if (op === 'scale') return primaryControllerSignal((sig as { input: ControllerSignal }).input);
  for (const i of (sig as { inputs?: ControllerSignal[] }).inputs ?? []) {
    const leaf = primaryControllerSignal(i);
    if (leaf) return leaf;
  }
  return undefined;
}

/**
 * Evaluate a measurement expression (see ControllerSignal).
 *
 * Every operator is total over its inputs except `ratio`, which is the one
 * that can be handed a divisor the plant legitimately makes zero - a steam
 * flow at startup, a level in an empty vessel. It throws rather than
 * returning an infinity that would arrive at the PI as a NaN two lines
 * later and freeze the loop silently. A ratio belongs on the SETPOINT,
 * where the denominator is a constant.
 */
export function evaluateControllerSignal(
  state: SimulationState, sig: ControllerSignal, ctlId: string
): number {
  const op = (sig as { op?: string }).op ?? 'signal';
  switch (op) {
    case 'signal': {
      const leaf = sig as { kind: ControllerSensorKind; targetId: string };
      return readSignalKind(state, leaf.kind, leaf.targetId, ctlId);
    }
    case 'const':
      return (sig as { value: number }).value;
    case 'scale': {
      const n = sig as { input: ControllerSignal; factor: number; offset?: number };
      return evaluateControllerSignal(state, n.input, ctlId) * n.factor + (n.offset ?? 0);
    }
    default: {
      const n = sig as { op: string; inputs: ControllerSignal[] };
      if (!Array.isArray(n.inputs) || n.inputs.length === 0) {
        throw new Error(`[ControlSystem] '${ctlId}': '${op}' has no inputs`);
      }
      const v = n.inputs.map(i => evaluateControllerSignal(state, i, ctlId));
      switch (op) {
        case 'sum': return v.reduce((a, b) => a + b, 0);
        case 'diff': return v.slice(1).reduce((a, b) => a - b, v[0]);
        case 'product': return v.reduce((a, b) => a * b, 1);
        case 'min': return Math.min(...v);
        case 'max': return Math.max(...v);
        case 'ratio': {
          let r = v[0];
          for (const d of v.slice(1)) {
            if (Math.abs(d) < 1e-12) {
              throw new Error(
                `[ControlSystem] '${ctlId}': ratio divides by ${d} - a measurement the ` +
                `plant can legitimately zero (a shut steam line, an empty vessel) does not ` +
                `belong under a divisor. Put the ratio on the setpoint instead, where the ` +
                `denominator is a constant.`);
            }
            r /= d;
          }
          return r;
        }
        default:
          throw new Error(`[ControlSystem] '${ctlId}': unknown sensor operator '${op}'`);
      }
    }
  }
}

function readSignalKind(
  state: SimulationState, kind: ControllerSensorKind, targetId: string, ctlId: string
): number {
  switch (kind) {
    case 'node-level': {
      const node = getNode(state, targetId, ctlId, 'sensor');
      return nodeLiquidLevel(node);
    }
    case 'node-pressure':
      return getNode(state, targetId, ctlId, 'sensor').fluid.pressure;
    case 'node-temperature':
      return getNode(state, targetId, ctlId, 'sensor').fluid.temperature;
    case 'connection-flow':
      return readConnectionFlow(state, targetId, ctlId);
    case 'reactor-power': {
      const n = state.neutronics;
      if (!n.coreId || n.nominalPower <= 0) {
        throw new Error(`[ControlSystem] '${ctlId}': reactor-power sensor but no core/neutronics present`);
      }
      return n.power / n.nominalPower;
    }
    case 'valve-position': {
      const v = state.components.valves.get(targetId);
      if (!v) throw new Error(`[ControlSystem] '${ctlId}': valve '${targetId}' not found`);
      return v.position;
    }
    case 'pump-speed': {
      const p = state.components.pumps.get(targetId);
      if (!p) throw new Error(`[ControlSystem] '${ctlId}': pump '${targetId}' not found`);
      return p.effectiveSpeed;
    }
    case 'otsg-superheat-fraction': {
      const node = getNode(state, targetId, ctlId, 'sensor');
      const cfg = node.otsg;
      if (!cfg) {
        throw new Error(
          `[ControlSystem] '${ctlId}': otsg-superheat-fraction sensor on '${targetId}', ` +
          `which is not a moving-boundary boiler tube node (no otsg state). Point it at a ` +
          `heat exchanger built with tubeModel 'moving-boundary'.`
        );
      }
      // Evaluate the sections HERE rather than reading otsg.lastEval. That
      // cache is written by the rate operator onto the solver's per-stage
      // clones, so it never reaches the accepted state a controller runs
      // on - a sensor reading it sees undefined forever and the loop sits
      // frozen at its setpoint, which is exactly how this one first failed.
      // The partition is solved from the node's totals, so the shared
      // evaluation path can simply be rerun on the accepted state.
      return evaluateOtsgSections(state, targetId, node).ev.sections[2].lengthFrac;
    }
    case 'otsg-outlet-temperature': {
      const node = getNode(state, targetId, ctlId, 'sensor');
      if (!node.otsg) {
        throw new Error(
          `[ControlSystem] '${ctlId}': otsg-outlet-temperature sensor on '${targetId}', ` +
          `which is not a moving-boundary boiler tube node (no otsg state). Point it at a ` +
          `heat exchanger built with tubeModel 'moving-boundary'.`
        );
      }
      // Evaluated here for the same reason as the superheat fraction above.
      return evaluateOtsgSections(state, targetId, node).ev.TSteamOut;
    }
    default:
      throw new Error(`[ControlSystem] '${ctlId}': unknown sensor kind '${kind}'`);
  }
}


function readConnectionFlow(state: SimulationState, connId: string, ctlId: string): number {
  const conn = state.flowConnections.find(c => c.id === connId);
  if (!conn) {
    throw new Error(`[ControlSystem] '${ctlId}': flow connection '${connId}' not found`);
  }
  return conn.massFlowRate;
}

function getNode(state: SimulationState, nodeId: string, ctlId: string, role: string): FlowNode {
  const node = state.flowNodes.get(nodeId);
  if (!node) {
    throw new Error(`[ControlSystem] '${ctlId}': ${role} flow node '${nodeId}' not found`);
  }
  return node;
}

/**
 * The fraction of a node's height that stands in liquid (0-1) - the same
 * number `nodeLiquidLevel` reports, expressed against the node's height so
 * a drawing can use it directly.
 *
 * Single-phase nodes are exact (a liquid node is full, a vapour node is
 * empty) rather than divided out, so a solid-liquid node cannot read as
 * 100.3% full through its own compressibility.
 */
export function nodeLiquidLevelFraction(node: FlowNode): number {
  const phase = node.fluid.phase;
  if (phase === 'vapor') return 0;
  if (phase === 'liquid') return 1;
  const height = node.height;
  if (height !== undefined && height > 0) return nodeLiquidLevel(node) / height;
  // No height declared: fall back to the volume fraction, which is what a
  // drawing of a shapeless node can show anyway.
  return node.volume > 0 ? nodeLiquidVolume(node) / node.volume : 0;
}

/**
 * The liquid's volume in a two-phase node: everything but the vapour space
 * the mixture solve left (nodeGasVolume) - the same split the draws and the
 * hydrostatic head use (connection-hydraulics). This used to be the liquid
 * mass over a density fit, which put the surface somewhere the node's own
 * equation of state did not (0.05% at 12 C, 3-4% near 100 and 200 C).
 */
function nodeLiquidVolume(node: FlowNode): number {
  return node.volume - Math.max(0, Math.min(node.volume, nodeGasVolume(node)));
}

/**
 * Where a node's fluid stands in layers, as fractions of its height: water up
 * to `liquid`, froth from there to `froth` (the two-phase level), and the
 * steam space above, each with its mean void. Water with steam carried down
 * into it has a void over 0, and a steam space with spray in it one under 1.
 * This is the same profile the draws at each connection come from
 * (phase-profile.ts), before their allowance for waves.
 */
export function nodePhaseLayers(node: FlowNode): PhaseLayers {
  if (node.fluid.phase !== 'two-phase') {
    const level = nodeLiquidLevelFraction(node);
    return { liquid: level, froth: level, liquidVoid: 0, frothVoid: 0, spaceVoid: 1 };
  }
  return profileLayers(nodeVoidProfile(node));
}

export function nodeLiquidLevel(node: FlowNode): number {
  const phase = node.fluid.phase;
  if (phase === 'vapor') return 0;
  const liquidVolume = phase === 'two-phase' ? nodeLiquidVolume(node) : node.volume;
  return calculateLiquidLevelWithObstructions(node, liquidVolume);
}
