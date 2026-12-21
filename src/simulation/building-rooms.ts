/**
 * A building divided into rooms by its floors.
 *
 * WHY A BUILDING OWNS ITS ROOMS, rather than each room being its own
 * component. The slab between two rooms is one piece of structure, and it
 * fails on the DIFFERENCE between what is above and below it. Model the rooms
 * as separate buildings and that slab has two owners and no agreed load: each
 * building's burst check compares its faces against its own container - which
 * for an uncontained building is the outdoors - so two rooms at 2.0 and 1.9
 * bar would be judged to fail their shared slab at a 1.0 bar load when it is
 * carrying 0.1. Giving one component all the rooms makes the slab's ownership
 * a non-question: it is declared once, between a named pair.
 *
 * FLOORS ARE ABSOLUTE ELEVATIONS, in the same frame as the building's own
 * `elevation`. A real building is matched to a general arrangement drawing,
 * which labels its floors and ceilings at absolute elevations, and those are
 * the numbers an author wants to type - at the cost that re-dimensioning the
 * building means revisiting them. The core grid went the other way, with its
 * axial bounds as fractions, because a core has no drawing to match and its
 * height moves.
 *
 * ONLY HORIZONTAL DIVISION. Floors work in any shape: a slice of a cylinder is
 * a shorter cylinder, so the shell formula is untouched and the slab is a
 * circular plate. A VERTICAL partition is a different matter and is not
 * offered, because in a cylinder it would be wrong in a way the model could
 * not notice: a cylinder's pressure capacity is membrane hoop stress, N = PR,
 * which presumes an unbroken axisymmetric shell. Cut it with a chord wall and
 * each room's outer boundary is an arc, which can only stand up if the wall
 * acts as a tie, and the junction carries a concentrated load membrane theory
 * does not produce. The model would keep applying Barlow with its assumption
 * violated. A rectangle has no such problem - its walls were always flat
 * plates in bending - so vertical partitions could be offered there later.
 */

export interface BuildingRoomSpec {
  /** Absolute elevation of the building's own base (m). */
  elevation: number;
  /** Total height above that base (m). */
  height: number;
  /** Absolute elevations of the floors dividing it, bottom to top. */
  floors?: number[];
  /** Thickness of each floor slab (m), same order as `floors`. */
  floorThickness?: number[];
  label?: string;
}

export interface BuildingRoom {
  /** Suffix for this room's node ids: '' when the building is one room, so
   *  an undivided building keeps the bare component id it always had. */
  suffix: string;
  /** 1-based, bottom room first - the number in the suffix. */
  index: number;
  /** Absolute elevations of this room's own floor and ceiling (m). */
  bottom: number;
  top: number;
  /** Clear height (m): top - bottom. */
  height: number;
  /** Share of the building's plan-area-times-height volume this room has.
   *  Sums to less than 1 when slabs take thickness out of the stack. */
  volumeFraction: number;
  /** The slab below and above this room, where one divides it from another
   *  room. Undefined where the boundary is the building's own floor or roof -
   *  those are exterior faces and belong to the building, not to a pair. */
  slabBelow?: { thickness: number; neighbourIndex: number };
  slabAbove?: { thickness: number; neighbourIndex: number };
}

/**
 * Divide a building into its rooms. One room (suffix '') when it has no
 * floors, which is every building that existed before this.
 *
 * The slabs take real thickness out of the stack: a room's clear height is
 * the gap between the slabs bounding it, not the floor-to-floor pitch. That
 * is what makes the volumes add up to less than the building's envelope, and
 * it is why `floors` are the elevations of the slab BOTTOMS - the surface a
 * room below sees as its ceiling.
 */
/**
 * A typed list of elevations or thicknesses, as the build dialog takes them.
 *
 * The format is what someone reading a general arrangement drawing would
 * write: `16.3, 31.7, 103.9`. Lives here, with the rooms, because the format
 * and the meaning are one thing - the dialog's preview of the rooms and the
 * component it finally builds have to parse it the same way or the preview is
 * a lie.
 *
 * An empty or blank string is no floors at all, i.e. an undivided building.
 * Anything that is not a number is an error rather than a silent zero: a
 * mistyped floor list must not quietly put a slab at elevation 0.
 */
export function parseElevationList(text: string | undefined): number[] {
  const trimmed = (text ?? '').trim();
  if (!trimmed) return [];
  return trimmed.split(/[,;\s]+/).filter(s => s).map(s => {
    const v = Number(s);
    if (!Number.isFinite(v)) {
      throw new Error(`[BuildingRooms] "${s}" is not a number - give floor ` +
        `elevations as a list like "16.3, 31.7, 103.9"`);
    }
    return v;
  });
}

/**
 * The slab thicknesses for `floors`: one per floor, or a single value used for
 * all of them, which is the common case and saves repeating it.
 */
export function floorThicknessFor(text: string | undefined, floorCount: number): number[] {
  const given = parseElevationList(text);
  if (floorCount === 0) return [];
  if (given.length === 0) return [];
  if (given.length === 1) return new Array<number>(floorCount).fill(given[0]);
  if (given.length !== floorCount) {
    throw new Error(`[BuildingRooms] ${given.length} slab thicknesses for ` +
      `${floorCount} floors - give one each, or one for all of them`);
  }
  return given;
}

export function buildingRooms(spec: BuildingRoomSpec): BuildingRoom[] {
  const where = `building '${spec.label ?? '?'}'`;
  const base = spec.elevation;
  const top = spec.elevation + spec.height;
  if (!(spec.height > 0)) {
    throw new Error(`[BuildingRooms] ${where}: height ${spec.height} m - a building needs one.`);
  }
  const floors = spec.floors;
  if (!floors || floors.length === 0) {
    return [{
      suffix: '', index: 1, bottom: base, top, height: spec.height, volumeFraction: 1,
    }];
  }

  const thickness = spec.floorThickness;
  if (thickness && thickness.length !== floors.length) {
    throw new Error(
      `[BuildingRooms] ${where}: ${floors.length} floors but ${thickness.length} ` +
      `thicknesses - give one thickness per floor, in the same order.`);
  }
  floors.forEach((z, i) => {
    const t = thickness ? thickness[i] : 0;
    if (!(z > base)) {
      throw new Error(
        `[BuildingRooms] ${where}: floor ${i + 1} is at ${z} m, at or below the building's ` +
        `own base of ${base} m. Floors divide the inside; the base is already a floor.`);
    }
    if (!(z + t < top)) {
      throw new Error(
        `[BuildingRooms] ${where}: floor ${i + 1} at ${z} m plus its ${t} m slab reaches ` +
        `${z + t} m, at or above the building's roof at ${top} m. Floors divide the inside; ` +
        `the roof is already a ceiling.`);
    }
    if (i > 0) {
      const prevTop = floors[i - 1] + (thickness ? thickness[i - 1] : 0);
      if (!(z > prevTop)) {
        throw new Error(
          `[BuildingRooms] ${where}: floor ${i + 1} at ${z} m is at or below the top of ` +
          `floor ${i} (${prevTop} m). Floors must be given bottom to top and must not ` +
          `overlap - a room of no height is not a room.`);
      }
    }
    if (!(t >= 0)) {
      throw new Error(`[BuildingRooms] ${where}: floor ${i + 1} has thickness ${t} m.`);
    }
  });

  // Room i spans from the top of the slab below it to the bottom of the slab
  // above it. The first room starts at the building's base, the last ends at
  // its roof.
  const rooms: BuildingRoom[] = [];
  const n = floors.length + 1;
  for (let i = 0; i < n; i++) {
    const below = i === 0 ? undefined : i - 1;          // index into floors
    const above = i === n - 1 ? undefined : i;
    const bottom = below === undefined
      ? base
      : floors[below] + (thickness ? thickness[below] : 0);
    const roomTop = above === undefined ? top : floors[above];
    rooms.push({
      suffix: `-r${i + 1}`,
      index: i + 1,
      bottom,
      top: roomTop,
      height: roomTop - bottom,
      volumeFraction: (roomTop - bottom) / spec.height,
      ...(below !== undefined ? {
        slabBelow: {
          thickness: thickness ? thickness[below] : 0,
          neighbourIndex: i,          // 1-based index of the room below
        },
      } : {}),
      ...(above !== undefined ? {
        slabAbove: {
          thickness: thickness ? thickness[above] : 0,
          neighbourIndex: i + 2,      // 1-based index of the room above
        },
      } : {}),
    });
  }
  return rooms;
}

/**
 * The room an elevation falls in, or the nearest one when it falls inside a
 * slab or outside the building.
 *
 * A component is placed in the room its BASE sits in - the convention Erick
 * chose, and the only one that is stable for something tall. Callers that
 * care whether a component spans more than one room should say so (the
 * factory logs it); this only answers where it starts.
 */
export function roomAt(rooms: BuildingRoom[], elevation: number): BuildingRoom {
  for (const room of rooms) {
    if (elevation >= room.bottom && elevation <= room.top) return room;
  }
  // Inside a slab, or past an end: take the nearest room by edge distance, so
  // a port drawn on a floor still lands somewhere sensible rather than
  // nowhere. Deterministic, and never silently the wrong end of the building.
  let best = rooms[0];
  let bestGap = Infinity;
  for (const room of rooms) {
    const gap = elevation < room.bottom ? room.bottom - elevation : elevation - room.top;
    if (gap < bestGap) { bestGap = gap; best = room; }
  }
  return best;
}
