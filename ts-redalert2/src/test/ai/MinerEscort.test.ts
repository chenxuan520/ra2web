import { expect, test } from "bun:test";
import { BuildStatus } from "../../game/gameobject/Building";
import { ObjectType, OrderType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { FieldArmyMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/fieldArmyMission";
import { MinerEscortMission, evacuateLiveDamagedMiners, updateMinerDamageWatch } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/minerEscortMission";

function vehicle(id: number, rx: number, name = "MTNK", owner = "bot") {
    return { id, name, owner, type: ObjectType.Vehicle, zone: ZoneType.Ground,
        tile: { rx, ry: 0, z: 0 }, hitPoints: 300, maxHitPoints: 300, canMove: true,
        rules: { name, type: ObjectType.Vehicle, isSelectableCombatant: true, primary: "105mm", harvester: name === "CMIN" },
        primaryWeapon: { maxRange: 6, minRange: 0, rules: { damage: 60, rof: 60 }, projectileRules: { isAntiGround: true } } };
}

function scenario(tankCount: number, interceptX = 22) {
    const miner = vehicle(80, 10, "CMIN");
    const raider = vehicle(90, 20, "HTNK", "enemy");
    const intercept = vehicle(91, interceptX, "HTNK", "enemy");
    const tanks = Array.from({ length: tankCount }, (_, i) => vehicle(i + 1, 13 + i));
    const own = [...tanks, miner];
    const enemies = [raider, intercept];
    const controller = new MissionController(() => {});
    const army = new FieldArmyMission(null, controller, () => {});
    Object.assign(army, { getInterceptionTargetId: () => intercept.id });
    for (const tank of tanks) army.addUnit(tank.id);
    controller.addMission(army);
    const escort = new MinerEscortMission(controller, () => army, () => {});
    controller.addMission(escort);
    let tick = 1;
    const getUnitData = (id: number) => [...own, ...enemies].find(unit => unit.id === id);
    const game: any = { getCurrentTick: () => tick, getPlayerData: () => ({ startLocation: new Vector2() }),
        getUnitData, getGameObjectData: getUnitData,
        getVisibleUnits: (_: string, relation: string, predicate: (r: any) => boolean = () => true) =>
            (relation === "self" ? own : enemies).filter(unit => predicate(unit.rules)).map(unit => unit.id) };
    return { army, escort, game, own, miner, raider,
        step() { const action = escort.onAiUpdate({ game, difficulty: "brutal", player: { name: "bot" } } as any); tick++; return action; } };
}

test("a shared interception keeps four of five live core tanks through successive escort requests", () => {
    const f = scenario(5);
    expect(f.step()).toEqual({ type: "requestSpecific", unitIds: [4], priority: 94 });
    expect(f.army.getUnitIds()).toEqual([1, 2, 3, 5]);
    f.escort.addUnit(4);
    expect(f.step()).toEqual({ type: "noop" });
    expect(f.army.getUnitIds()).toEqual([1, 2, 3, 5]);
});

test("a distinct raid can draw two of four available donors", () => {
    const f = scenario(4, 35);
    expect(f.step()).toEqual({ type: "requestSpecific", unitIds: [4, 3], priority: 94 });
    expect(f.army.getUnitIds()).toEqual([1, 2]);
});

test("a free escort can help while four live core tanks stay in the shared interception", () => {
    const f = scenario(4);
    f.own.push({ ...vehicle(5, 17), hitPoints: 0 }, vehicle(6, 8));
    f.army.addUnit(5);
    expect(f.step()).toEqual({ type: "requestSpecific", unitIds: [6], priority: 94 });
    expect(f.army.getUnitIds()).toEqual([1, 2, 3, 4, 5]);
});

test.each(["damage", "weapon range"])("an urgent shared raid with %s still permits a full escort", reason => {
    const f = scenario(5);
    if (reason === "damage") {
        updateMinerDamageWatch(f.game, "bot", [f.miner] as any);
        f.miner.hitPoints -= 50;
    } else {
        f.raider.primaryWeapon.maxRange = 10;
    }
    expect(f.step()).toEqual({ type: "requestSpecific", unitIds: [4, 3], priority: 94 });
});

function evacuationScenario() {
    const miner = vehicle(80, 10, "CMIN");
    const enemy = vehicle(90, 20, "HTNK", "enemy");
    const construction = { id: 101, tile: { rx: 7, ry: 0 }, hitPoints: 1000, buildStatus: BuildStatus.BuildUp };
    const ready = { id: 102, tile: { rx: 0, ry: 0 }, hitPoints: 1000, buildStatus: BuildStatus.Ready };
    let tick = 30;
    const orders: unknown[][] = [];
    const memory = new Map<number, { refineryId: number; tick: number }>();
    const game: any = { getCurrentTick: () => tick, getVisibleUnits: () => [101, 102],
        getUnitData: (id: number) => [construction, ready].find(unit => unit.id === id) };
    const step = (at: number) => {
        tick = at;
        return evacuateLiveDamagedMiners(game, "bot", { orderUnits: (...command) => orders.push(command) },
            [miner] as any, [enemy] as any, 0.5, 10, 10, memory);
    };
    return { miner, enemy, orders, step };
}

test("a damaged miner uses the ready refinery and keeps one dock order during the cooldown", () => {
    const f = evacuationScenario();
    expect(f.step(30).size).toBe(0);
    f.miner.hitPoints = 240;
    expect(f.step(60).has(80)).toBe(true);
    expect(f.step(90).has(80)).toBe(true);
    expect(f.orders).toEqual([[[80], OrderType.Dock, 102]]);
    expect(f.step(150).has(80)).toBe(true);
    expect(f.orders).toEqual([[[80], OrderType.Dock, 102], [[80], OrderType.Dock, 102]]);
});

test("a visible V6 Terror Drone still evacuates an undamaged miner", () => {
    const f = evacuationScenario();
    f.enemy.name = "DRON";
    expect(f.step(30).has(80)).toBe(true);
    expect(f.orders).toEqual([[[80], OrderType.Dock, 102]]);
});

test("a weapon unable to hit the miner does not divert it to the dock", () => {
    const f = evacuationScenario();
    f.miner.hitPoints = 140;
    f.enemy.primaryWeapon.projectileRules.isAntiGround = false;
    expect(f.step(30).size).toBe(0);
    expect(f.orders).toEqual([]);
});
