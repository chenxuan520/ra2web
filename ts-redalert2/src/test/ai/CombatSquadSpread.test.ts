import { expect, test } from "bun:test";
import { AttackState, MovementZone, ObjectType, OrderType, SpeedType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { BRUTAL_PARAMS } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/brutalParams";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";
import { LandType } from "../../game/type/LandType";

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


test("reserved press armor approaches its verified firing tile, shoots its building and yields to local armor", () => {
    let tick = 0;
    const units = [tank(1, 15, 12)];
    Object.assign(units[0].primaryWeapon.rules, { cellRangefinding: true });
    const factory = { id: 90, name: "GAWEAP", owner: "enemy", type: ObjectType.Building, tile: { rx: 30, ry: 12, z: 0 },
        foundation: { width: 4, height: 3 }, rules: { armor: 1, type: ObjectType.Building, weaponsFactory: true, strength: 1000 } };
    const rival = { ...tank(91, 29, 12), owner: "enemy" };
    Object.assign(rival.rules, { type: ObjectType.Vehicle, primary: "120mm" });
    const enemies: any[] = [factory];
    const game: any = { getCurrentTick: () => tick, getPlayerData: () => ({ startLocation: new Vector2() }),
        getUnitData: (id: number) => [...units, ...enemies].find(unit => unit.id === id),
        getVisibleUnits: () => [],
        mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true, isVisibleTile: () => true } };
    const mission: any = { getUnitIds: () => [1], getUnitsMatchingByRule: () => [1],
        getCenterOfMass: () => new Vector2(units[0].tile.rx, 12), getMaxDistanceToCenterOfMass: () => 0,
        getUniqueName: () => "press-fixture" };
    const squad = new CombatSquad(new Vector2(), new Vector2(24, 12), 15);
    const run = () => {
        const actionBatcher = new ActionBatcher();
        const orders: any[][] = [];
        squad.onAiUpdate({ game, actionBatcher, difficulty: "brutal", player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint: () => enemies.map(enemy => ({ unitId: enemy.id })) } } as any,
            mission, () => {}, undefined, undefined,
            { target: factory as any, firingPoint: new Vector2(24, 12), coreIds: new Set([1]) });
        actionBatcher.resolve({ orderUnits: (...args: any[]) => { orders.push(args); } } as any, game.mapApi);
        return orders;
    };
    expect(run()).toEqual([[[1], OrderType.Move, 24, 12]]);
    units[0].tile.rx = 24;
    tick = 6;
    expect(run()).toEqual([[[1], OrderType.Attack, 90]]);
    enemies.push(rival);
    units[0].isFiring = true;
    tick = 12;
    expect(run()).toEqual([]);
    units[0].isFiring = false;
    tick = 18;
    expect(run()).toEqual([[[1], OrderType.Attack, 91]]);
});

test("Grizzlies keep a direct attack on the visible Terror Drone in the opening engagement", () => withSpread(1, () => {
    const units = [[1400, 68, 103], [1405, 66, 101], [1414, 62, 103], [1422, 57, 105]].map(([id, x, y]) => {
        const unit = tank(id, x, y);
        return { ...unit, name: "MTNK", hitPoints: 300, maxHitPoints: 300, tile: { ...unit.tile, z: 4 },
            rules: { ...unit.rules, name: "MTNK" },
            primaryWeapon: { ...unit.primaryWeapon, maxRange: 5, rules: { ...unit.primaryWeapon.rules, damage: 65 },
                warheadRules: { verses: new Map([[9, 0.6]]) } } };
    });
    const droneModel = tank(1402, 58, 113);
    const drone = { ...droneModel, name: "DRON", owner: "enemy", hitPoints: undefined, maxHitPoints: undefined,
        tile: { ...droneModel.tile, z: 4 }, primaryWeapon: undefined,
        rules: { ...droneModel.rules, name: "DRON", primary: "DroneJump", armor: 9, strength: 100 } };
    const game: any = { getCurrentTick: () => 5220, getPlayerData: () => ({ startLocation: new Vector2(57, 98) }),
        getUnitData: (id: number) => [...units, drone].find(unit => unit.id === id),
        getVisibleUnits: (_player: string, relation: string, filter = (_rules: any) => true) =>
            (relation === "enemy" ? [drone] : units).filter(unit => filter(unit.rules)).map(unit => unit.id),
        mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 4 }), isVisibleTile: () => true, isPassableTile: () => true } };
    const unitIds = units.map(unit => unit.id);
    const mission: any = { getUnitIds: () => unitIds, getUnitsMatchingByRule: () => unitIds,
        getCenterOfMass: () => new Vector2(63, 103), getMaxDistanceToCenterOfMass: () => 7, getUniqueName: () => "fieldArmy" };
    const actionBatcher = new ActionBatcher(), commands: any[][] = [];
    const squad = new CombatSquad(new Vector2(57, 98), new Vector2(61, 116), 25);
    squad.onAiUpdate({ game, actionBatcher, difficulty: "brutal", player: { name: "bot" },
        matchAwareness: { getHostilesNearPoint: () => [{ unitId: drone.id }] } } as any, mission, () => {});
    actionBatcher.resolve({ orderUnits: (...args: any[]) => { commands.push(args); } } as any, game.mapApi);
    expect(commands).toEqual([[unitIds, OrderType.Attack, drone.id]]);
}));

test.each(["ready", "cooling", "blocked"] as const)(
    "near an infectious Drone the field army uses a proven shared volley only when %s",
    (condition) => {
        const units = [tank(1, 10, 12), tank(2, 10, 13)].map(unit => ({
            ...unit, tileElevation: 0,
            primaryWeapon: {
                ...unit.primaryWeapon,
                cooldownTicks: condition === "cooling" && unit.id === 2 ? 30 : 0,
                rules: { ...unit.primaryWeapon.rules, cellRangefinding: true },
                projectileRules: { isAntiGround: true, subjectToWalls: true },
                warheadRules: { verses: new Map([[1, 1], [9, 0.6]]) },
            },
        }));
        const drone = { ...tank(90, 14, 12), owner: "enemy", name: "DRON", hitPoints: 100, maxHitPoints: 100,
            tileElevation: 0, rules: { ...units[0].rules, name: "DRON", armor: 9, strength: 100 },
            primaryWeapon: { ...units[0].primaryWeapon, maxRange: 1.83,
                rules: { ...units[0].primaryWeapon.rules, damage: 50 },
                warheadRules: { verses: new Map([[1, 1]]), parasite: true } },
        };
        const rival = { ...tank(91, 12, 12), owner: "enemy" };
        const enemies = [drone, rival];
        const game: any = {
            getCurrentTick: () => 4800, getPlayerData: () => ({ startLocation: new Vector2() }),
            getUnitData: (id: number) => [...units, ...enemies].find(unit => unit.id === id),
            getVisibleUnits: () => [],
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0,
                    landType: condition === "blocked" && rx === 13 ? LandType.Wall : LandType.Clear }),
                isVisibleTile: () => true, isPassableTile: () => true,
            },
        };
        const mission: any = { getUnitIds: () => [1, 2], getUnitsMatchingByRule: () => [1, 2],
            getCenterOfMass: () => new Vector2(10, 12), getMaxDistanceToCenterOfMass: () => 1,
            getUniqueName: () => "fieldArmy" };
        const actionBatcher = new ActionBatcher(), orders: any[][] = [];
        const squad = new CombatSquad(new Vector2(), new Vector2(22, 12), 15);
        squad.onAiUpdate({ game, actionBatcher, difficulty: "brutal", player: { name: "bot" },
            campaign: { intent: "defend" }, matchAwareness: { getHostilesNearPoint: () => enemies.map(enemy => ({ unitId: enemy.id })) },
        } as any, mission, () => {});
        actionBatcher.resolve({ orderUnits: (...args: any[]) => { orders.push(args); } } as any, game.mapApi);
        expect(orders).toEqual(condition === "ready"
            ? [[[1, 2], OrderType.Attack, drone.id]] : [[[1, 2], OrderType.Attack, rival.id]]);
    },
);
