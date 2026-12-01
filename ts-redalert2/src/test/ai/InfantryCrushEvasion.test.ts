import { expect, test } from "bun:test";
import { MapApi, ObjectType, UnitData, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { getInfantryCrushEscapePoint, isObservedGroundCrusher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/infantryCrushing";

const at = (rx: number, ry: number, z = 4) => ({ rx, ry, z });
const soldier = { id: 1868, name: "E1", tile: at(37, 76) } as UnitData;
const crusher = (id: number, rx: number, ry: number) => ({ id, name: "HTNK", type: ObjectType.Vehicle,
    zone: ZoneType.Ground, rules: { crusher: true }, tile: at(rx, ry) }) as UnitData;
const rhino = crusher(1850, 39, 73);
const map = {
    getTile: at,
    isVisibleTile: () => true,
    hasBridgeOnTile: () => false,
    isPassableTile: () => true,
    findPath: (_speed: unknown, from: unknown, to: unknown) => [to, from],
} as unknown as MapApi;
const safe = () => true;

test("a visible Rhino's observed approach leaves the same-height GI a lateral step", () => {
    expect(getInfantryCrushEscapePoint(soldier, [rhino], new Map([[1850, at(40, 72)]]), map, "bot", safe))
        .toEqual(new Vector2(38, 77));
});

test("a crushing Flak Track follows the same visible approach rules", () => {
    const flak = { ...rhino, name: "HTK" };
    expect(isObservedGroundCrusher(flak)).toBe(true);
    expect(isObservedGroundCrusher({ ...flak, rules: { ...flak.rules, crusher: false } })).toBe(false);
    expect(isObservedGroundCrusher({ ...flak, name: "FV" })).toBe(false);
    expect(isObservedGroundCrusher({ ...flak, onBridge: true })).toBe(false);
    const observed = [flak].filter(isObservedGroundCrusher);
    expect(getInfantryCrushEscapePoint(soldier, observed, new Map([[flak.id, at(40, 72)]]), map, "bot", safe))
        .toEqual(new Vector2(38, 77));
    expect(getInfantryCrushEscapePoint(soldier, observed, new Map(), map, "bot", safe)).toBeNull();
});

test.each([
    ["stops", at(39, 73)],
    ["moves away", at(38, 74)],
    ["passes alongside", at(39, 72)],
    ["changes elevation", at(40, 72, 5)],
    ["moves more than an adjacent tile", at(42, 70)],
] as const)("the GI maintains position when the tank %s", (_description, before) => {
    expect(getInfantryCrushEscapePoint(soldier, [rhino], new Map([[1850, before]]), map, "bot", safe)).toBeNull();
});

test("a second visible tank lane blocks the lateral exit", () => {
    const otherRhino = crusher(1835, 39, 77);
    const previous = new Map([[1850, at(40, 72)], [1835, at(40, 77)]]);
    expect(getInfantryCrushEscapePoint(soldier, [rhino, otherRhino], previous, map, "bot", safe)).toBeNull();
});

test("the GI requires a visible same-level path to the exact lateral tile", () => {
    const before = new Map([[1850, at(40, 72)]]);
    const tryMap = (changes: Partial<MapApi>) => getInfantryCrushEscapePoint(soldier, [rhino], before, { ...map, ...changes }, "bot", safe);
    expect(tryMap({ isVisibleTile: tile => tile.rx === 37 })).toBeNull();
    expect(tryMap({ getTile: (rx, ry) => at(rx, ry, rx === 37 ? 4 : 5) as ReturnType<MapApi["getTile"]> })).toBeNull();
    expect(tryMap({ hasBridgeOnTile: tile => (tile as any).rx === 38 })).toBeNull();
    expect(tryMap({ isPassableTile: () => false })).toBeNull();
    expect(tryMap({ findPath: () => [] })).toBeNull();
    expect(getInfantryCrushEscapePoint(soldier, [rhino], before, map, "bot", () => false)).toBeNull();
});
