/**
 * Scenario: a list of timed events that act on the plant while it runs, so
 * an accident sequence can be shipped as a loadable preset instead of a
 * script. Plain data with no imports - shared by the plant description
 * (src/types.ts) and the simulation state (src/simulation/types.ts).
 *
 * Each event fires once, when simulation time first reaches `time`, and
 * applies its actions in order. Actions address the same simulation
 * components a user would operate by hand, so nothing here bypasses the
 * physics: a tripped pump coasts down on its own model, a shut governor
 * bottles the boiler on its own model.
 */

export type ScenarioAction =
  /** Trip or restart a pump; `speed` is the speed fraction it is set to. */
  | { kind: 'pump'; id: string; running: boolean; speed?: number }
  /** Set a valve position (0 shut .. 1 open). */
  | { kind: 'valve'; id: string; position: number }
  /** Put a controller in manual at a fixed output, or back to auto; trip logic in manual is inhibited. */
  | { kind: 'controller'; id: string; mode: 'auto' | 'manual'; manualOutput?: number }
  /** Set a turbine node's governor valve directly (0 shut .. 1 open). */
  | { kind: 'turbine-governor'; id: string; value: number }
  /** Move a water body's surface (m above datum) to a level, over `over` seconds (a tsunami). */
  | { kind: 'water-level'; id: string; surface: number; over?: number }
  /**
   * Tear a hole in a component, whatever its pressure is doing.
   *
   * This is the SAME break a pressure burst opens - the same break
   * connection, discharging to the containing building or, for an
   * uncontained component, to the open air and onto the ground - so a
   * scripted failure looks and behaves like a real one. What the script
   * supplies is only what the pressure check would otherwise work out for
   * itself: how big the hole is and where it sits. An earthquake cracking
   * a fuel-pool liner is not an overpressure event, and nothing should have
   * to pretend it is.
   */
  | {
      kind: 'burst'; id: string;
      /** Break area (m2). Give exactly one of `area` or `fraction`. */
      area?: number;
      /** Break area as a fraction of the component's own flow area. */
      fraction?: number;
      /**
       * Height of the break above the component's base (m) - the centre of
       * the opening when it has a height. Default 0 - the floor.
       */
      elevation?: number;
      /**
       * Vertical extent of the opening (m), centred on `elevation`. A tall
       * tear draws a blend of what stands across it, so the leak crossfades
       * from water to vapour as the level sweeps past, with no threshold.
       */
      openingHeight?: number;
      /**
       * Compass bearing the break faces, degrees (0 = north, 90 = east).
       * Unset = the component's seeded direction. It is the way the spray
       * goes - pick the side the ground falls away to.
       */
      bearing?: number;
      /** Banner text, in place of the generic breach wording. */
      breachMessage?: string;
    }
  /**
   * Shake the camera for `seconds` of REAL time (an earthquake felt through
   * the control-room window). Purely a view effect - it moves the render
   * transform and nothing in the plant - so the seconds are wall-clock,
   * not simulation time: at 60x a three-second jolt of simulation would be
   * fifty milliseconds and the player would never see it. `amplitude` is the
   * peak camera offset in screen pixels at the start of the jolt, which then
   * decays to nothing.
   */
  | { kind: 'shake'; seconds: number; amplitude?: number }
  /**
   * Electrical model only (PlantState.electrical): lose or restore the grid
   * at a switchyard (a loss of offsite power).
   */
  | { kind: 'offsite-power'; id: string; available: boolean }
  /** Open or close a breaker. Closing also clears an overload trip. */
  | { kind: 'breaker'; id: string; closed: boolean }
  /** Start or stop a diesel generator. */
  | { kind: 'diesel'; id: string; running: boolean }
  /** Open or close a turbine-generator's output breaker (closing onto a live grid needs it in step). */
  | { kind: 'generator-breaker'; id: string; closed: boolean }
  /** Trip a turbine-generator's turbine (stop valves shut), or reset the trip. */
  | { kind: 'turbine-trip'; id: string; reset?: boolean }
  /**
   * Trip the reactor: rods fully in, the rod controller stands down. For a
   * plant without an electrical model, this is what a blackout does to rod
   * drives that hold their rods on power (the electrical model trips them
   * itself when it has one). A blackout that HOLDS the rods is the extra
   * failure, scripted by leaving this out and putting the rod controller in
   * manual.
   */
  | { kind: 'scram'; reason: string };

export interface ScenarioEvent {
  /** Simulation time (s) at which the event fires. */
  time: number;
  /** What happened, in the operator's words - shown as a notification. */
  message: string;
  actions: ScenarioAction[];
}

export interface ScenarioSpec {
  /**
   * What this scenario is called. Set by saving the plant under a name (and
   * carried by a preset that ships one), editable by hand in the Scenario
   * Details panel. Purely a label - nothing in the physics reads it.
   */
  name?: string;
  /** Short description of the whole sequence, for the preset catalog. */
  description?: string;
  events: ScenarioEvent[];
}
