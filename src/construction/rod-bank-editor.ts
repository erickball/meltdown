/**
 * The rod banks in a core's dialog. The rows write the very array the model
 * stores into a hidden input; none is one bank, all through the core.
 */
import { checkRodBanks } from '../simulation/operators/region-neutronics';
import type { RodBank } from '../simulation/types';

/** Why a core of this many rings cannot have these banks, or null. */
export function rodBankProblem(banks: RodBank[], rings: number): string | null {
  if (!banks.length) return null;
  // (an emptied field is null once it has been through JSON)
  const k = banks.findIndex(b => [b.share, b.stuckAt, ...(b.rings ?? []), ...(b.travel ?? [])].some(x => x === null || Number.isNaN(x)));
  if (k >= 0) return `Rod bank ${banks[k].name ?? k + 1} has an empty field`;
  const shares = banks.reduce((s, b) => s + (b.share ?? 1 / banks.length), 0);
  if (Math.abs(shares - 1) > 1e-6) return `The rod banks have ${parseFloat((shares * 100).toFixed(2))}% of the rods between them; it has to be 100%`;
  try {
    checkRodBanks(banks, rings, 'core');
    return null;
  } catch (e) {
    return (e as Error).message.replace(/^\[\w+\] core 'core'[,:] /, '');
  }
}

const STYLE = 'font-size: 11px; min-width: 0; padding: 4px 6px;';
const BUTTON = 'background: #3a4a5a; color: #adf; border: 1px solid #4a6a8a; padding: 4px 10px; border-radius: 4px; cursor: pointer; font-size: 11px;';

function labelled(text: string, title: string, ...parts: (HTMLElement | string)[]): HTMLElement {
  const box = document.createElement('label');
  box.title = title;
  box.style.cssText = 'display: flex; flex-wrap: wrap; gap: 4px; align-items: center; font-size: 11px; margin: 0;';
  box.append(text, ...parts);
  return box;
}

function percent(value: number, changed: (v: number) => void): HTMLInputElement {
  const el = document.createElement('input');
  el.type = 'number';
  el.step = 'any';
  el.min = '0';
  el.max = '100';
  el.value = value === null ? '' : String(parseFloat((value * 100).toPrecision(6)));
  el.style.cssText = `${STYLE} width: 58px;`;
  el.addEventListener('input', () => changed(parseFloat(el.value) / 100));
  return el;
}

function choice(options: [string, string][], value: string, changed: (v: string) => void): HTMLSelectElement {
  const el = document.createElement('select');
  el.style.cssText = `${STYLE} width: auto;`;
  for (const [id, text] of options) el.add(new Option(text, id, false, id === value));
  el.addEventListener('change', () => changed(el.value));
  return el;
}

/** The banks as rows, over the hidden `input` that carries them. `locked`: why this core can have none. */
export function rodBankPanel(input: HTMLInputElement, locked?: string): HTMLElement {
  const box = document.createElement('div');
  const field = (name: string): HTMLInputElement | null => document.getElementById(`option-${name}`) as HTMLInputElement | null;
  const count = (name: string): number => Math.max(1, Math.round(Number(field(name)?.value)) || 1);
  const read = (): RodBank[] => JSON.parse(input.value);
  const write = (banks: RodBank[]): void => {
    input.value = JSON.stringify(banks);
    input.dispatchEvent(new Event('change'));
  };
  const words = (text: string, colour = '#9ab'): HTMLElement => {
    const el = document.createElement('div');
    el.style.cssText = `font-size: 11px; color: ${colour};`;
    el.textContent = text;
    return el;
  };
  const adds = (parts: number[]): string => `adds to ${parseFloat((parts.reduce((s, x) => s + x, 0) * 100).toFixed(2))}%`;
  const wrong = (parts: number[]): boolean => !(Math.abs(parts.reduce((s, x) => s + x, 0) - 1) < 1e-6);

  const draw = (): void => {
    box.innerHTML = '';
    if (locked) { box.append(words(locked)); return; }
    const rings = count('radialRings');
    if (rings * count('axialNodes') === 1) { box.append(words('One bank, all through the core. To have more, cut the core into levels or rings above.')); return; }
    const banks = read();
    if (!banks.length) box.append(words('One bank, all through the core.'));
    const total = words('', '#f88');
    const share = (b: RodBank): number => b.share ?? 1 / read().length;
    const sayTotal = (): void => {
      const all = read().map(share);
      total.textContent = all.length && wrong(all) ? `The banks' share of the rods ${adds(all)}; it has to be 100%.` : '';
      equal.style.display = read().some(b => b.share !== undefined) ? '' : 'none';
    };
    const equal = document.createElement('button');
    equal.type = 'button';
    equal.textContent = 'Share rods equally';
    equal.style.cssText = `${BUTTON} margin-left: 6px;`;
    equal.addEventListener('click', () => { write(read().map(({ share: _, ...b }) => b)); draw(); });
    banks.forEach((bank, k) => {
      const change = (edit: (b: RodBank) => void, redraw = false): void => {
        const now = read();
        edit(now[k]);
        write(now);
        if (redraw) draw(); else sayTotal();
      };
      const row = document.createElement('div');
      row.style.cssText = 'display: flex; flex-wrap: wrap; gap: 5px 12px; align-items: center; padding: 6px; margin-bottom: 4px; border: 1px solid #3a4452; border-radius: 4px;';

      const name = document.createElement('input');
      name.type = 'text';
      name.placeholder = `Bank ${k + 1}`;
      name.title = 'Name of this bank';
      name.value = bank.name ?? '';
      name.style.cssText = `${STYLE} flex: 1 1 75%;`;
      name.addEventListener('input', () => change(b => { if (name.value.trim()) b.name = name.value.trim(); else delete b.name; }));

      const out = document.createElement('button');
      out.type = 'button';
      out.textContent = '\u00d7';
      out.title = 'Take this bank out';
      out.style.cssText = 'background: #3a2a2a; color: #faa; border: 1px solid #6a4a4a; padding: 2px 8px; border-radius: 4px; cursor: pointer; font-size: 12px;';
      out.addEventListener('click', () => { write(read().filter((_, i) => i !== k)); draw(); });

      const travel = bank.travel ?? [0, 1];
      const moves = (i: 0 | 1) => (v: number): void => change(b => { const t: [number, number] = [...(b.travel ?? [0, 1])]; t[i] = v; b.travel = t; });
      const stuck = document.createElement('input');
      stuck.type = 'checkbox';
      stuck.style.cssText = 'width: auto; margin: 0;';
      stuck.checked = bank.stuckAt !== undefined;
      stuck.addEventListener('change', () => change(b => { if (stuck.checked) b.stuckAt = 1; else delete b.stuckAt; }, true));

      row.append(name, out,
        labelled('', 'How much of all the control rod in the core is in this bank',
          percent(share(bank), v => {
            const now = read(), each = now.map(share);     // (once one says, they all have to)
            now.forEach((b, i) => { b.share = i === k ? v : each[i]; });
            write(now);
            sayTotal();
          }), '% of the rods'),
        labelled('from', 'Which end of the core it goes in at', choice([['top', 'the top'], ['below', 'underneath']], bank.fromBelow ? 'below' : 'top',
          v => change(b => { if (v === 'below') b.fromBelow = true; else delete b.fromBelow; }))),
        labelled('moves out from', 'The core has one rod position, 0% in and 100% out. This bank starts out at the first of these and is all the way out at the second. ' +
          'Banks at 0-60% and 40-100% come out one after the other, overlapping.', percent(travel[0], moves(0)), 'to', percent(travel[1], moves(1)), '%'));
      if (rings > 1) {
        const even = labelled('spread', 'Where across the core its rods stand', choice([['even', 'evenly'], ['rings', 'by ring']], bank.rings ? 'rings' : 'even',
          v => change(b => { if (v === 'rings') b.rings = Array.from({ length: rings }, (_, i) => i ? 0 : 1); else delete b.rings; }, true)));
        row.append(even);
        if (bank.rings) {
          const sum = words('', '#f88');
          const say = (r: number[]): void => { sum.textContent = wrong(r) ? adds(r) : ''; };
          row.append(labelled('middle', 'How much of this bank is in each ring, from the middle of the core outward', ...bank.rings.map((x, r) =>
            percent(x, v => change(b => { b.rings![r] = v; say(b.rings!); }))), 'outside, %'), sum);
          say(bank.rings);
        }
      }
      row.append(labelled('', 'It stays where it is whatever the rest do, even in a scram', stuck, 'stuck'));
      if (bank.stuckAt !== undefined) row.append(labelled('at', '0% is all the way in, 100% all the way out', percent(bank.stuckAt, v => change(b => { b.stuckAt = v; })), '% out'));
      box.append(row);
    });
    const add = document.createElement('button');
    add.type = 'button';
    add.textContent = '+ Add a bank';
    add.style.cssText = BUTTON;
    add.addEventListener('click', () => {
      const now = read();
      // (the first one added stands beside the one there was)
      write(now.length ? [...now, now[0].share === undefined ? {} : { share: 0 }] : [{}, {}]);
      draw();
    });
    box.append(total, add, equal);
    sayTotal();
  };

  field('radialRings')?.addEventListener('input', () => {
    // A bank spread by ring has a share for each ring there now is
    const rings = count('radialRings');
    write(read().map(b => b.rings ? { ...b, rings: Array.from({ length: rings }, (_, i) => b.rings![i] ?? 0) } : b));
    draw();
  });
  field('axialNodes')?.addEventListener('input', draw);
  draw();
  return box;
}
