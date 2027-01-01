/**
 * The offsite doses window: weather and people in, doses and harm out, worked
 * from the run's release log as it stands when the button is pressed.
 */
import { assessLog, DEFAULT_RESPONSE, evenPopulation, type Consequences, type Harm } from './consequences/consequences';
import { STABILITIES, type Stability, type Weather } from './consequences/atmosphere';
import { DEFAULT_SITE } from './consequences/plume';
import { ratedPower } from './consequences/source-term';
import type { ReleaseRecord } from './simulation/release-log';

const MILE = 1609.344;
let open: HTMLElement | null = null;

interface Field { key: string; label: string; value: string; tip: string; min?: number; max?: number; options?: Array<[string, string]> }
const FIELDS: Field[] = [
  { key: 'wind', label: 'Wind (m/s)', value: '5', min: 0.5, max: 40, tip: 'Wind speed 10 m above the ground. A light wind carries the plume slowly and thins it less, so doses are higher. Starts at the wind the plant itself stands in, if one is set.' },
  { key: 'toward', label: 'Blowing toward (deg)', value: '90', min: 0, max: 360, tip: 'The direction the plume goes, clockwise from north. Everyone is spread evenly round this made-up site, so it changes nothing yet.' },
  { key: 'stability', label: 'Air', value: 'D', tip: 'Pasquill stability class. Sunny, churning air (A) thins a plume quickly. A calm clear night (F) keeps it narrow and low: the worst case for people nearby.',
    options: STABILITIES.map((s, i) => [s, `${s} - ${['very unstable', 'unstable', 'slightly unstable', 'neutral', 'stable', 'very stable'][i]}`]) },
  { key: 'rain', label: 'Rain (mm/h)', value: '0', min: 0, max: 100, tip: 'Rain washes aerosol out of the plume onto the ground. Noble gas is not affected.' },
  { key: 'lid', label: 'Mixing height (m)', value: '1000', min: 100, max: 5000, tip: 'The height the air mixes up to. The plume cannot rise or spread past it.' },
  { key: 'density', label: 'People per km2', value: '100', min: 0, max: 20000, tip: 'The same everywhere from half a mile out to 50 miles; nobody lives closer. 100 per km2 is about 2 million people in all.' },
  { key: 'prior', label: 'Core before the log began', value: 'decay', tip: 'How hard the core had run in the month before, which sets how much iodine and xenon it holds. The decay heat it started with is what the simulation used, but some presets start at low power, with little iodine. Full power gives the usual inventory of a plant that has been running.',
    options: [['decay', 'As its decay heat says'], ['full', 'A month at full power']] },
];

/** `read` gives the log and the outside air in K as they are now; `plantWind` is
 *  the wind the plant stands in, m/s, if it has one. */
export function showOffsiteDoses(read: () => { log: ReleaseRecord; airTemperature: number }, plantWind?: number): void {
  open?.remove();
  const root = open = document.createElement('div');
  root.className = 'component-dialog';
  root.innerHTML = `<div class="dialog-content" style="width: 720px;">
    <div class="dialog-header"><h3>&#9762; Offsite doses</h3><button class="dialog-close" title="Close">&times;</button></div>
    <div class="dialog-body">
      <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">${FIELDS.map(f => `
        <label title="${f.tip}">${f.label}${f.options
          ? `<select data-key="${f.key}">${f.options.map(([v, t]) => `<option value="${v}"${v === f.value ? ' selected' : ''}>${t}</option>`).join('')}</select>`
          : `<input type="number" step="any" data-key="${f.key}" value="${f.value}" min="${f.min}" max="${f.max}" />`}</label>`).join('')}
      </div>
      <button class="btn-primary" data-run style="margin: 12px 0;" title="Works from everything released so far. The run does not have to be paused.">Work out doses</button>
      <div data-out style="font-size: 13px; line-height: 1.5;"></div>
    </div></div>`;
  document.body.appendChild(root);
  const close = () => { root.remove(); if (open === root) open = null; };
  if (plantWind) root.querySelector<HTMLInputElement>('[data-key="wind"]')!.value = String(plantWind);
  root.querySelector('.dialog-close')!.addEventListener('click', close);
  // Typing here must not reach the plant's own keys
  root.addEventListener('keydown', e => { e.stopPropagation(); if (e.key === 'Escape') close(); });
  const out = root.querySelector<HTMLElement>('[data-out]')!;
  const run = root.querySelector<HTMLButtonElement>('[data-run]')!;
  run.addEventListener('click', () => {
    const get = (key: string) => root.querySelector<HTMLInputElement | HTMLSelectElement>(`[data-key="${key}"]`)!.value;
    for (const f of FIELDS) {
      if (f.options) continue;
      const v = parseFloat(get(f.key));
      if (!(v >= f.min! && v <= f.max!)) { out.textContent = `${f.label} must be from ${f.min} to ${f.max}.`; return; }
    }
    out.textContent = 'Working...';
    run.disabled = true;
    // Let that show first: days of release take some seconds
    setTimeout(() => {
      try {
        const { log, airTemperature } = read();
        const weather: Weather = {
          windSpeed: +get('wind'), windToward: +get('toward'), stability: get('stability') as Stability,
          rain: +get('rain'), mixingHeight: +get('lid'), temperature: airTemperature,
        };
        const prior = get('prior') === 'full' ? ratedPower(log) : log.priorPower;
        const people = evenPopulation(DEFAULT_SITE, +get('density'));
        out.innerHTML = results(assessLog(log, weather, DEFAULT_SITE, people, DEFAULT_RESPONSE, prior), log, prior);
      } catch (e) {
        out.textContent = `Could not work out the doses: ${(e as Error).message}`;
        throw e;
      } finally {
        run.disabled = false;
      }
    }, 30);
  });
}

function dose(sv: number): string {
  if (sv === 0) return '0';
  if (sv < 1e-6) return '< 0.001 mSv';
  const m = sv * 1000;
  return m < 1000 ? `${m < 100 ? +m.toPrecision(2) : Math.round(m)} mSv` : `${sv < 100 ? +sv.toPrecision(2) : Math.round(sv)} Sv`;
}
function count(n: number): string {
  if (n === 0) return '0';
  if (n < 0.01) return '< 0.01';
  return n < 10 ? `${+n.toPrecision(2)}` : Math.round(n).toLocaleString('en-US');
}

function results(c: Consequences, log: ReleaseRecord, prior: number): string {
  if (c.rings.length === 0) return 'Nothing radioactive has left the plant since the log began.';
  const rated = ratedPower(log);
  const low = rated > 0 && prior < 0.5 * rated
    ? `<div style="color: #fb6; margin-bottom: 8px;">This core began the log with the decay heat of a month at ${Math.round(100 * prior / rated)}% power, so it holds little iodine and xenon. Choose "A month at full power" above for a plant that has been running.</div>` : '';
  const near = c.within(DEFAULT_RESPONSE.zone);
  const row = (name: string, tip: string, f: (h: Harm) => string) =>
    `<tr title="${tip}"><td>${name}</td><td>${f(near)}</td><td>${f(c.total)}</td></tr>`;
  const p = c.total.byPathway, share = (x: number) => `${Math.round(100 * x / c.total.personSv)}%`;
  const pick = [1, 3, 5, 7, 9, 12, 14, 16, 19];
  return `${low}
    <table class="offsite-table"><tr><th></th><th>Within 10 miles</th><th>Within 50 miles</th></tr>
      ${row('Early deaths', 'From radiation sickness within weeks. Only above about 2 Gy to the bone marrow.', h => count(h.earlyDeaths))}
      ${row('Lung injuries', 'Pneumonitis, from more than 9 Gy to the lungs.', h => count(h.lungInjuries))}
      ${row('Cancer deaths, every dose counted', 'The linear no-threshold assumption: tiny doses to many people add up. Over a lifetime.', h => count(h.cancerDeaths.all))}
      ${row('...only from people over 6.2 mSv', 'Leaves out anyone given less than a year of average US background and medical dose.', h => count(h.cancerDeaths.aboveBackground))}
      ${row('...only from people over 50 mSv', 'Leaves out doses the Health Physics Society says are too small to put a number on.', h => count(h.cancerDeaths.above50mSv))}
      ${row('Dose to everyone, person-Sv', 'The effective dose of every person added together.', h => count(h.personSv))}
    </table>
    <div style="margin: 8px 0;" title="Where the total dose came from, by how it reaches people.">
      By route: cloud overhead ${share(p.cloud)}, breathed in ${share(p.inhaled)}, ground ${share(p.ground)}, breathed back up off the ground ${share(p.resuspended)}.</div>
    <table class="offsite-table"><tr><th>Straight downwind</th>
        <th title="Someone who does nothing about it for a week, in and out of the house as usual.">Carrying on as usual</th>
        <th title="The same person's thyroid, mostly from breathing iodine.">Their thyroid</th>
        <th title="Someone outdoors all week.">Outdoors all week</th></tr>
      ${pick.map(r => { const x = c.rings[r]; return `<tr><td>${(x.radius / MILE).toFixed(1)} mi</td><td>${dose(x.peakEffective)}</td><td>${dose(x.peakThyroid)}</td><td>${dose(x.peakOutdoors)}</td></tr>`; }).join('')}
    </table>
    <div style="color: #99aacc; margin-top: 8px;">
      First week only. ${c.alarm === null
        ? 'The alarm never sounds: too little has left the fuel, and too little dose has reached the site boundary. Nobody is told to leave.'
        : `Alarm at ${(c.alarm.time / 3600).toFixed(1)} h, ${c.alarm.cause === 'fuel'
          ? 'when 0.25% of the core\'s noble gas was out of the fuel' : 'when enough had been let out to give 10 mSv, or 50 mSv to the thyroid, half a mile away'}.
      Then 99.5% of people within 10 miles take shelter after 2.75 h, leave an hour later and crawl through ten hours of traffic.`}
      Others are moved a day or more after the plume arrives if they would get over 10 mSv.
      Counts noble gas, iodine and cesium only, so a badly damaged core would really do more harm than this.
    </div>`;
}
