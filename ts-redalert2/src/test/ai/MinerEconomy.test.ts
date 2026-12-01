import { describe, expect, mock, test } from "bun:test";
import { BuildStatus } from "@/game/gameobject/Building";
import { LandType } from "@/game/type/LandType";
import { ObjectType, OrderType, SpeedType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { MinerDefence } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/minerDefence";
import { findHarvesterRaidThreat } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/minerEscortMission";

function fixture() {
    let tick = 60;
    const miner: any = {
        id: 7, name: "HARV", owner: "bot", type: ObjectType.Vehicle, tile: { rx: 0, ry: 0, z: 0 },
        rules: { name: "HARV", harvester: true, crusher: true, speedType: SpeedType.Track },
        hitPoints: 1000, maxHitPoints: 1000, canMove: true, isWarpedOut: false, isIdle: true,
        zone: ZoneType.Ground, onBridge: false,
    };
    const miners = [miner];
    const refineries: any[] = [{ id: 10, owner: "bot", tile: { rx: 0, ry: -12, z: 0 }, rules: { refinery: true }, hitPoints: 1000, buildStatus: BuildStatus.Ready }];
    const enemies: any[] = [];
    const resources: any[] = [{ tile: { rx: 4, ry: 0, z: 0 }, ore: 0, gems: 10 }];
    const hidden = new Set<string>();
    const blocked = new Set<string>();
    const key = (tile: any) => `${tile.rx},${tile.ry}`;
    const actions = { orderUnits: mock((..._args: any[]) => {}) };
    const getUnitData = (id: number) => [...miners, ...refineries, ...enemies].find(unit => unit.id === id);
    const game: any = {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ name: "bot", startLocation: new Vector2() }),
        getVisibleUnits: (_name: string, relation: string, predicate = (_rules: any) => true) =>
            (relation === "enemy" ? enemies : [...miners, ...refineries]).filter(unit => predicate(unit.rules)).map(unit => unit.id),
        getUnitData,
        getGameObjectData: getUnitData,
        mapApi: {
            getAllTilesResourceData: () => resources,
            isVisibleTile: (tile: any) => !hidden.has(key(tile)),
            getTileResourceData: (tile: any) => resources.find(resource => key(resource.tile) === key(tile)) ?? { ore: 0, gems: 0 },
            getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
            findPath: (_speed: number, start: any, end: any) => blocked.has(key(end.tile)) ? [] : [end, start],
        },
    };
    const context: any = { game, player: { name: "bot", actions }, difficulty: "brutal" };
    const controller = new MinerDefence();
    return { miner, miners, refineries, enemies, resources, hidden, blocked, game, context, actions,
        run: () => controller.onAiUpdate(context), at(value: number) { tick = value; } };
}

function hostile(id: number, rx: number, ry = 0) {
    return {
        id, owner: "enemy", name: "HTNK", type: ObjectType.Vehicle, tile: { rx, ry, z: 0 },
        rules: { name: "HTNK", isSelectableCombatant: true, primary: "120mm" },
        primaryWeapon: { rules: { damage: 90 }, projectileRules: { isAntiGround: true }, maxRange: 6 },
    };
}

function warCommuteFixture() {
    const f = fixture();
    const ground = (rx: number, ry = 0) => ({ rx, ry, z: 0 });
    Object.assign(f.miner, {
        isIdle: false, harvestedOre: 0, harvestedGems: 0, velocity: new Vector2(),
        rules: { ...f.miner.rules, storage: 20 },
    });
    f.miners.push({ ...f.miner, id: 8, tile: ground(0, 1) }, { ...f.miner, id: 9, tile: ground(0, 2) });
    Object.assign(f.refineries[0], { tile: ground(-8, -1), hitPoints: 1000, foundation: { width: 4, height: 3 } });
    f.resources[0] = { tile: ground(5), ore: 20, gems: 0 };
    f.resources.push({ tile: ground(25, 15), ore: 0, gems: 30 });
    f.at(6000);
    return { ...f, ground };
}

describe("independent miner economy", () => {
    test("an idle healthy miner gathers visible gems without an infantry rush", () => {
        const f = fixture();
        f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledWith([7], OrderType.Gather, 4, 0);
    });

    test("gem selection uses distance rather than a miner ID modulo the entire resource field", () => {
        const f = fixture();
        f.resources.push({ tile: { rx: 25, ry: 0, z: 0 }, ore: 0, gems: 10 });
        f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledWith([7], OrderType.Gather, 4, 0);
    });

    test("an unreachable nearest gem does not prevent using a reachable visible gem", () => {
        const f = fixture();
        f.blocked.add("4,0");
        f.resources.push({ tile: { rx: 6, ry: 0, z: 0 }, ore: 0, gems: 10 });
        f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledWith([7], OrderType.Gather, 6, 0);
        f.actions.orderUnits.mockClear();
        f.blocked.add("6,0");
        f.at(150);
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("hidden or hostile-covered gems are never chosen", () => {
        const f = fixture();
        f.hidden.add("4,0");
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
        f.hidden.clear();
        f.enemies.push(hostile(20, 4));
        f.at(90);
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("visibility is checked before reading hidden gem amounts", () => {
        const f = fixture();
        f.hidden.add("4,0");
        Object.defineProperty(f.resources[0], "gems", { get() { throw new Error("Hidden resource read"); } });
        expect(() => f.run()).not.toThrow();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("gather orders preserve busy, injured and already gem-mining harvesters", () => {
        for (const update of [{ isIdle: false }, { hitPoints: 600 }, { tile: { rx: 4, ry: 0, z: 0 } }]) {
            const f = fixture();
            Object.assign(f.miner, update);
            f.run();
            expect(f.actions.orderUnits).not.toHaveBeenCalled();
        }
    });

    test("gem orders are bounded to one per miner per 90 ticks", () => {
        const f = fixture();
        f.run();
        f.at(90); f.run();
        f.at(120); f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledTimes(1);
        f.at(150); f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledTimes(2);
    });

    test("a threatened injured miner retreats without requiring six approaching infantry", () => {
        const f = fixture();
        f.miner.hitPoints = 400;
        f.enemies.push(hostile(20, 3));
        f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledWith([7], OrderType.Dock, 10);
    });

    test("late ore migration proceeds for a healthy miner while an injured miner retreats", () => {
        const f = fixture();
        f.miner.hitPoints = 400;
        f.enemies.push(hostile(20, 3));
        f.resources[0] = { tile: { rx: 25, ry: 15, z: 0 }, ore: 20, gems: 0 };
        f.miners.push({ ...f.miner, id: 8, name: "CMIN", hitPoints: 1000, tile: { rx: 15, ry: 0, z: 0 } });
        f.at(6000);
        f.run();
        expect(f.actions.orderUnits.mock.calls).toEqual([
            [[7], OrderType.Dock, 10],
            [[8], OrderType.Gather, 25, 15],
        ]);
    });

    test("a miner taking fresh damage docks before it can be sent to safe gems", () => {
        const f = fixture();
        f.resources[0].tile.rx = 25;
        f.enemies.push(hostile(20, 3));
        f.miner.isIdle = false;
        f.run();

        f.miner.hitPoints = 800;
        f.miner.isIdle = true;
        f.at(90);
        f.run();
        expect(f.actions.orderUnits.mock.calls).toEqual([[[7], OrderType.Dock, 10]]);
    });

    test("the shorter raid search preserves damage alerts for outfield escorts", () => {
        const f = fixture();
        f.miner.tile.rx = 54;
        f.miners.push({ ...f.miner, id: 8, tile: { rx: 0, ry: 0, z: 0 } });
        const raider = hostile(20, 68);
        f.enemies.push(raider);
        expect(findHarvesterRaidThreat(f.game, "bot", f.enemies, 60)).toBeUndefined();

        f.miner.hitPoints = 800;
        f.at(90);
        expect(findHarvesterRaidThreat(f.game, "bot", f.enemies, 48)).toBeUndefined();
        expect(findHarvesterRaidThreat(f.game, "bot", f.enemies, 60)).toBe(raider);

        f.at(360);
        expect(findHarvesterRaidThreat(f.game, "bot", f.enemies, 60)).toBeUndefined();
    });

    test("a still-threatened miner retries docking after the cooldown even while busy", () => {
        const f = fixture();
        f.miner.hitPoints = 400;
        f.miner.isIdle = false;
        f.enemies.push(hostile(20, 3));
        f.run();
        f.at(90); f.run();
        f.at(120); f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledTimes(1);
        f.at(150); f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledTimes(2);
        expect(f.actions.orderUnits).toHaveBeenLastCalledWith([7], OrderType.Dock, 10);
    });

    test("a refinery becomes a retreat destination only when ready and present", () => {
        const f = fixture();
        f.miner.hitPoints = 400;
        f.miner.isIdle = false;
        f.enemies.push(hostile(20, 3));
        f.refineries[0].buildStatus = BuildStatus.BuildUp;
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
        f.refineries[0].buildStatus = BuildStatus.Ready;
        f.refineries[0].isWarpedOut = true;
        f.at(90); f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
        f.refineries[0].isWarpedOut = false;
        f.at(120); f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledWith([7], OrderType.Dock, 10);
    });

    test("weapons that cannot hit the miner do not interrupt income", () => {
        const f = fixture();
        f.miner.hitPoints = 400;
        const enemy = hostile(20, 3);
        enemy.primaryWeapon.projectileRules.isAntiGround = false;
        f.enemies.push(enemy);
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("a mature Soviet economy reserves a short regular ore commute for one empty War Miner", () => {
        const f = warCommuteFixture();
        const scan = mock(f.game.mapApi.getAllTilesResourceData);
        f.game.mapApi.getAllTilesResourceData = scan;
        f.run();
        expect(f.actions.orderUnits.mock.calls).toEqual([[[7], OrderType.Gather, 5, 0]]);
        expect(scan).toHaveBeenCalledTimes(2);
        f.at(6030);
        f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledTimes(1);

        f.hidden.add("5,0");
        f.resources.push({ tile: f.ground(6), ore: 20, gems: 0 });
        f.at(6060);
        f.run();
        expect(f.actions.orderUnits).toHaveBeenLastCalledWith([8], OrderType.Gather, 6, 0);
        expect(f.actions.orderUnits).toHaveBeenCalledTimes(2);
    });

    test("local ore keeps the worker already there and yields to a short sustainable gem route", () => {
        const occupied = warCommuteFixture();
        occupied.miners[1].tile = occupied.ground(5);
        occupied.miners[1].harvestedOre = 1;
        occupied.run();
        expect(occupied.actions.orderUnits).not.toHaveBeenCalled();

        const gems = warCommuteFixture();
        gems.miner.isIdle = true;
        gems.resources.push({ tile: gems.ground(3), ore: 0, gems: 20 });
        gems.run();
        expect(gems.actions.orderUnits.mock.calls).toEqual([[[7], OrderType.Gather, 3, 0]]);

        const working = warCommuteFixture();
        working.miner.tile = working.ground(3);
        working.resources.push({ tile: working.ground(3), ore: 0, gems: 1 });
        working.run();
        expect(working.actions.orderUnits.mock.calls).toEqual([[[8], OrderType.Gather, 5, 0]]);
    });

    test("a short ore commute needs a ready refinery, a return path and visible ground", () => {
        const unfinished = warCommuteFixture();
        unfinished.refineries[0].buildStatus = BuildStatus.BuildUp;
        unfinished.run();
        expect(unfinished.actions.orderUnits).not.toHaveBeenCalled();

        const blocked = warCommuteFixture();
        blocked.blocked.add("-4,0");
        blocked.run();
        expect(blocked.actions.orderUnits).not.toHaveBeenCalled();

        const hidden = warCommuteFixture();
        hidden.hidden.add("2,0");
        hidden.game.mapApi.findPath = (_speed: number, start: any, end: any) =>
            [end, { tile: hidden.ground(2), onBridge: false }, start];
        hidden.run();
        expect(hidden.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("a local War Miner commute skips ground tiles occupied by a bridge", () => {
        const f = warCommuteFixture();
        f.game.mapApi.findPath = (_speed: number, start: unknown, end: unknown) =>
            [end, { tile: { ...f.ground(2), onBridgeLandType: LandType.Road }, onBridge: false }, start];
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("the ore commute preserves early economy, full holds, bridge movement and Chrono Miners", () => {
        const early = warCommuteFixture();
        early.at(5970);
        early.run();
        expect(early.actions.orderUnits).not.toHaveBeenCalled();

        const cargo = warCommuteFixture();
        for (const miner of cargo.miners) miner.harvestedOre = 1;
        const findPath = mock(cargo.game.mapApi.findPath);
        cargo.game.mapApi.findPath = findPath;
        cargo.run();
        expect(cargo.actions.orderUnits).not.toHaveBeenCalled();
        expect(findPath).not.toHaveBeenCalled();

        const bridge = warCommuteFixture();
        bridge.miner.onBridge = true;
        bridge.run();
        expect(bridge.actions.orderUnits).not.toHaveBeenCalled();

        const docking = warCommuteFixture();
        docking.miner.tile = docking.ground(-4);
        for (const miner of docking.miners.slice(1)) miner.velocity = new Vector2(1, 0);
        docking.run();
        expect(docking.actions.orderUnits).not.toHaveBeenCalled();

        const allied = warCommuteFixture();
        allied.miner.name = "CMIN";
        allied.run();
        expect(allied.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("the retreat refinery is the closest safe one to the miner, not the spawn point", () => {
        const f = fixture();
        f.miner.tile.rx = 15;
        f.miner.hitPoints = 400;
        f.refineries[0].tile.rx = -10;
        f.refineries.push({ id: 11, owner: "bot", tile: { rx: 20, ry: 10, z: 0 }, rules: { refinery: true }, hitPoints: 1000, buildStatus: BuildStatus.Ready });
        f.enemies.push(hostile(20, 16));
        f.run();
        expect(f.actions.orderUnits).toHaveBeenCalledWith([7], OrderType.Dock, 11);
    });

    test("a refinery covered by visible hostiles is not a retreat destination", () => {
        const f = fixture();
        f.miner.hitPoints = 400;
        f.refineries[0].tile.ry = 2;
        f.enemies.push(hostile(20, 3));
        f.run();
        expect(f.actions.orderUnits).not.toHaveBeenCalled();
    });

    test("a healthy miner and the normal profile retain their existing behavior", () => {
        const healthy = fixture();
        healthy.resources.length = 0;
        healthy.enemies.push(hostile(20, 3));
        healthy.run();
        expect(healthy.actions.orderUnits).not.toHaveBeenCalled();
        const normal = fixture();
        normal.context.difficulty = "normal";
        normal.run();
        expect(normal.actions.orderUnits).not.toHaveBeenCalled();
    });
});
