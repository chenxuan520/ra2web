import { expect, test } from "bun:test";
import { AttackState, MapApi, ObjectType, OrderType, SpeedType, StanceType, UnitData, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";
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

function deployedGiInRhinoLane() {
    const weapon = { maxRange: 6, minRange: 0, cooldownTicks: 10, rules: { damage: 15, rof: 18, burst: 1 },
        projectileRules: { isAntiGround: true }, warheadRules: { verses: new Map([[0, 1]]) } };
    const gi = { id: 1245, owner: "bot", name: "E1", type: ObjectType.Infantry, tile: at(85, 109),
        zone: ZoneType.Ground, stance: StanceType.Deployed, canMove: false, isIdle: false, isFiring: false,
        attackState: AttackState.PrepareToFire, hitPoints: 125, maxHitPoints: 125, secondaryWeapon: weapon,
        rules: { name: "E1", type: ObjectType.Infantry, isSelectableCombatant: true, crushable: true,
            speedType: SpeedType.Foot, speed: 10.24 } };
    const tank = { ...crusher(1256, 89, 106), owner: "other",
        rules: { ...rhino.rules, type: ObjectType.Vehicle, isSelectableCombatant: true, armor: 0 } };
    const safety = { visible: true, path: true };
    let tick = 0;
    const commands: unknown[][] = [];
    const actions = { orderUnits: (...args: unknown[]) => commands.push(args) };
    const game = { getCurrentTick: () => tick, getPlayerData: () => ({ startLocation: new Vector2(71, 118) }),
        getVisibleUnits: (_: string, relation: string, predicate = (_rules: unknown) => true) =>
            (relation === "self" ? [gi] : safety.visible ? [tank] : []).filter(u => predicate(u.rules)).map(u => u.id),
        getUnitData: (id: number) => id === gi.id ? gi : safety.visible && id === tank.id ? tank : undefined,
        mapApi: { ...map, findPath: (_speed: unknown, from: unknown, to: unknown) => safety.path ? [to, from] : [] } };
    const mission = { getUnitIds: () => [gi.id], getUnitsMatchingByRule: () => [gi.id],
        getCenterOfMass: () => new Vector2(85, 109), getMaxDistanceToCenterOfMass: () => 0,
        getUniqueName: () => "fieldArmy" };
    const squad = new CombatSquad(new Vector2(71, 118), new Vector2(87, 110), 15);
    return { gi, tank, safety, step(next: number) {
        tick = next;
        commands.length = 0;
        const actionBatcher = new ActionBatcher();
        squad.onAiUpdate({ game, actionBatcher, difficulty: "brutal", player: { name: "bot", actions },
            matchAwareness: { getHostilesNearPoint: () => safety.visible ? [{ unitId: tank.id }] : [] } } as any,
        mission as any, () => {});
        actionBatcher.resolve(actions as any, game.mapApi as any);
        return [...commands];
    } };
}

test("a deployed GI stands up first, verifies mobility and exits before ordinary commands resume", () => {
    const f = deployedGiInRhinoLane();
    f.step(0);
    f.tank.tile = at(88, 107);
    expect(f.step(6)).toEqual([[[1245], OrderType.Deploy, 1245]]);
    expect(f.step(8)).toEqual([]);

    f.gi.stance = StanceType.None;
    f.gi.canMove = true;
    expect(f.step(10)).toEqual([[[1245], OrderType.Move, 84, 108]]);
    expect(f.step(12)).toEqual([]);
    expect(f.step(18)).toEqual([]);

    f.gi.tile = at(84, 108);
    f.gi.isIdle = true;
    expect(f.step(20)).toEqual([]);
    expect(f.step(24)).toEqual([]);
});

test("a live firing burst or unproved egress does not toggle a deployed GI", () => {
    const firing = deployedGiInRhinoLane();
    firing.step(0);
    firing.tank.tile = at(88, 107);
    firing.gi.isFiring = true;
    expect(firing.step(6)).toEqual([]);

    const blocked = deployedGiInRhinoLane();
    blocked.step(0);
    blocked.tank.tile = at(88, 107);
    blocked.safety.path = false;
    expect(blocked.step(6).some(command => command[1] === OrderType.Deploy)).toBe(false);
});

test.each(["lost visibility", "lost path"] as const)("standing up does not spend a Move after %s", reason => {
    const f = deployedGiInRhinoLane();
    f.step(0);
    f.tank.tile = at(88, 107);
    expect(f.step(6)).toEqual([[[1245], OrderType.Deploy, 1245]]);
    f.gi.stance = StanceType.None;
    f.gi.canMove = true;
    if (reason === "lost visibility") f.safety.visible = false;
    else f.safety.path = false;
    expect(f.step(8)).toEqual([]);
});
