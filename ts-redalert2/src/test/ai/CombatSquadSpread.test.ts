import { expect, test } from "bun:test";
import { AttackState, MovementZone, ObjectType, OrderType, SpeedType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { BRUTAL_PARAMS } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/brutalParams";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";

function withSpread(enabled: number, run: () => void) {
    const params = BRUTAL_PARAMS.assault as typeof BRUTAL_PARAMS.assault & Record<string, number>;
    const values = { engageSpread: enabled, spreadSpacing: 2, spreadMaxOffset: 8 };
    const previous = Object.fromEntries(Object.keys(values).map(key => [key, params[key]]));
    Object.assign(params, values);
    try { run(); } finally {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete params[key];
            else params[key] = value;
        }
    }
}

function tank(id: number, x: number, y: number) {
    return { id, name: "HTNK", owner: "bot", type: ObjectType.Vehicle, tile: { rx: x, ry: y, z: 0 },
        zone: ZoneType.Ground, hitPoints: 400, maxHitPoints: 400, canMove: true, isIdle: false,
        isFiring: false, attackState: AttackState.Idle,
        rules: { name: "HTNK", armor: 1, isSelectableCombatant: true, speedType: SpeedType.Track, movementZone: MovementZone.Normal },
        primaryWeapon: { maxRange: 6, minRange: 0, cooldownTicks: 0, rules: { damage: 90, rof: 60, burst: 1 },
            projectileRules: { isAntiGround: true }, warheadRules: { verses: new Map([[1, 1]]) } } };
}
function geometry(rows = [10, 11, 12, 13, 14]) {
    const units = rows.map((y, index) => tank(index + 1, 10, y));
    const game: any = { mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true } };
    const squad = new CombatSquad(new Vector2(), new Vector2(30, 12), 15);
    return { game, units, squad,
        slot(unit = units[0], target = new Vector2(30, 12), range = 6, minRange = 0) {
            expect(typeof (squad as any).spreadSlot).toBe("function");
            return (squad as any).spreadSlot(game, unit, units, new Vector2(10, 12), target, range, minRange) as Vector2 | null;
        } };
}

test("F2 firing positions preserve lateral rank within maximum weapon range", () => withSpread(1, () => {
    const f = geometry();
    const target = new Vector2(30, 12);
    const slots = f.units.map(unit => f.slot(unit, target));
    expect(slots).toEqual([9, 10, 12, 14, 15].map(y => new Vector2(25, y)));
    expect(slots.every(slot => slot !== null && slot.distanceTo(target) <= 6)).toBe(true);
}));
test("F2 wide formation curves both wings forward within weapon range", () => withSpread(1, () => {
    const f = geometry([8, 9, 10, 11, 12, 13, 14, 15, 16]);
    const target = new Vector2(30, 12);
    const slots = f.units.map(unit => f.slot(unit, target));
    expect(slots.every(slot => slot !== null && slot.distanceTo(target) <= 6)).toBe(true);
    const leftWing = slots[0]!, center = slots[4]!, rightWing = slots[8]!;
    expect(leftWing.x).toBeGreaterThan(center.x);
    expect(rightWing.x).toBe(leftWing.x);
    expect(center.y - leftWing.y).toBeGreaterThan(0);
    expect(rightWing.y - center.y).toBe(center.y - leftWing.y);
}));
test("F2 diagonal firing positions remain inside both weapon ranges after rounding", () => withSpread(1, () => {
    const f = geometry(), target = new Vector2(27, 25);
    for (const unit of f.units) {
        const slot = f.slot(unit, target, 6.5, 5.5);
        expect(slot).not.toBeNull();
        expect(slot!.distanceTo(target)).toBeGreaterThanOrEqual(5.5);
        expect(slot!.distanceTo(target)).toBeLessThanOrEqual(6.5);
    }
}));
test("F2 blocked firing position falls back to the original attack", () => withSpread(1, () => {
    const f = geometry(); f.game.mapApi.isPassableTile = (tile: any) => tile.rx !== 25;
    expect(f.slot()).toBeNull();
}));
test("F2 passable but unreachable firing positions fall back to the original attack", () => withSpread(1, () => {
    const f = geometry(); f.game.mapApi.findPath = (_speed: unknown, start: unknown) => [start];
    expect(f.slot()).toBeNull();
}));
test("F2 target at the center has no approach direction", () => withSpread(1, () => {
    const f = geometry(); expect(f.slot(f.units[0], new Vector2(10, 12))).toBeNull();
}));
test("F2 switch changes the central tank from direct attack to attack-move firing position", () => {
    for (const enabled of [0, 1]) withSpread(enabled, () => {
        const units = [10, 11, 12, 13, 14].map((y, index) => tank(index + 1, 15, y));
        const enemy = { ...tank(90, 30, 12), owner: "enemy" };
        const game: any = { getCurrentTick: () => 0, getPlayerData: () => ({ startLocation: new Vector2() }),
            getUnitData: (id: number) => [...units, enemy].find(unit => unit.id === id),
            getVisibleUnits: (_player: string, relation: string, filter = (_rules: any) => true) =>
                (relation === "enemy" ? [enemy] : units).filter(unit => filter(unit.rules)).map(unit => unit.id),
            mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true } };
        const mission: any = { getUnitIds: () => units.map(unit => unit.id),
            getUnitsMatchingByRule: (_game: any, filter: (rules: any) => boolean) => units.filter(unit => filter(unit.rules)).map(unit => unit.id),
            getCenterOfMass: () => new Vector2(15, 12), getMaxDistanceToCenterOfMass: () => 2, getUniqueName: () => "spread-fixture" };
        const actionBatcher = new ActionBatcher(), commands: any[][] = [];
        const squad = new CombatSquad(new Vector2(), new Vector2(30, 12), 15);
        squad.onAiUpdate({ game, actionBatcher, difficulty: "brutal", player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint: () => [{ unitId: enemy.id }] } } as any, mission, () => {});
        actionBatcher.resolve({ orderUnits: (...args: any[]) => { commands.push(args); } } as any, game.mapApi);
        const central = commands.filter(command => command[0].includes(3));
        expect(central).toEqual(enabled ? [[[3], OrderType.AttackMove, 25, 12]] : [[[1, 2, 3, 4, 5], OrderType.Attack, 90]]);
    });
});
