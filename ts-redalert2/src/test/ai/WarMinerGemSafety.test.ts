import { expect, mock, test } from "bun:test";
import { BuildStatus } from "@/game/gameobject/Building";
import { GameApi, ObjectType, OrderType, SpeedType, UnitData, Vector2 } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { distributeBrutalMiners } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/minerDistribution";

function fixture({ ore = 40, oreX = 6, gemX = 36, storage = 40, tick = 5700,
    names = ["HARV", "HARV"], idle = true, oreVisible = true, localThreat = false,
    ready = true, cargo = 0, onBridge = false, route = "direct", extraMiner = false,
    nearbyGem = false, repeat = false, minerX = 10, minerY = 0, health = 1000 } = {}) {
    const local = { tile: { rx: oreX, ry: 0 }, get ore() {
        if (!oreVisible) throw new Error("Read hidden ore");
        return ore;
    }, gems: 0 };
    const gems = { tile: { rx: gemX, ry: 0 }, ore: 0, gems: 20 };
    const miners = names.map((name, index) => ({
        id: index + 1, name, tile: idle ? { rx: minerX, ry: minerY } : local.tile,
        rules: { name, harvester: true, storage, speedType: SpeedType.Track },
        hitPoints: health, maxHitPoints: 1000, isIdle: idle, onBridge, harvestedOre: cargo,
    })) as unknown as UnitData[];
    const refinery = { id: 10, tile: { rx: 0, ry: 0 }, rules: { refinery: true }, hitPoints: 1000,
        buildStatus: ready ? BuildStatus.Ready : BuildStatus.BuildUp };
    const enemy = { id: 20, tile: { rx: oreX, ry: 5 }, rules: { type: ObjectType.Vehicle, isSelectableCombatant: true } };
    const otherMiner = { id: 30, rules: { harvester: true } };
    const owned = [...miners, refinery, ...(extraMiner ? [otherMiner] : [])];
    const resources = [local, gems, ...(nearbyGem ? [{ tile: { rx: 20, ry: 0 }, ore: 0, gems: 20 }] : [])];
    const objects = [...owned, ...(localThreat ? [enemy] : [])];
    const getUnit = (id: number) => objects.find(unit => unit.id === id);
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ name: "bot", startLocation: new Vector2() }),
        getVisibleUnits: (_: string, relation: string, filter: (rules: any) => boolean) =>
            (relation === "self" ? owned : localThreat ? [enemy] : []).filter(unit => filter(unit.rules)).map(unit => unit.id),
        getUnitData: getUnit,
        getGameObjectData: getUnit,
        mapApi: {
            getAllTilesResourceData: () => resources,
            isVisibleTile: (tile: { rx: number; ry: number }) => (tile !== local.tile || oreVisible) && (route !== "hidden" || tile.rx !== 8),
            getTileResourceData: (tile: { rx: number; ry: number }) => tile === local.tile ? local : undefined,
            findPath: (_speed: number, start: { onBridge: boolean }, end: { tile: { rx: number; ry: number }; onBridge: boolean }) => {
                if (onBridge && !start.onBridge) return [start];
                if (end.tile.rx !== oreX) return [start, end];
                if (route === "too-long") throw new Error("Queried a route beyond the local node limit");
                if (route === "diagonal") return Array.from({ length: 16 }, (_, i) =>
                    ({ tile: { rx: end.tile.rx + i, ry: end.tile.ry + i }, onBridge: false }));
                if (route === "blocked") return [start];
                if (route === "wrong-layer") return [start, { ...end, onBridge: true }];
                if (route === "bridge" || route === "hidden") return [start, { tile: { rx: 8, ry: 0 }, onBridge: true }, end];
                return [start, end];
            },
        },
    } as unknown as GameApi;
    const actions = { orderUnits: mock((..._args: unknown[]) => {}) };
    const memory = new Map();
    const run = () => distributeBrutalMiners(game, "bot", actions, miners, localThreat ? [enemy as unknown as UnitData] : [], memory);
    run();
    if (repeat) { tick += 30; run(); }
    return actions.orderUnits;
}

test.each([true, false])("a full safe local load guards War Miners against distant gems when idle is %j", idle => {
    expect(fixture({ idle })).not.toHaveBeenCalled();
});

test("the exact native storage boundary controls the guard", () => {
    expect(fixture({ storage: 20, ore: 20 })).not.toHaveBeenCalled();
    expect(fixture({ storage: 20, ore: 19 })).toHaveBeenCalledWith([1], OrderType.Gather, 36, 0);
});

test("ore must be visible, safe and served to hold War Miners near a refinery", () => {
    for (const options of [{ oreVisible: false }, { localThreat: true }, { oreX: 12 }]) {
        expect(fixture(options)).toHaveBeenCalledWith([1], OrderType.Gather, 36, 0);
    }
});

test("nearby gems and the Chrono Miner's distant gem option stay available", () => {
    expect(fixture({ gemX: 30 })).toHaveBeenCalledWith([1], OrderType.Gather, 30, 0);
    expect(fixture({ names: ["HARV", "CMIN"] }).mock.calls).toEqual([[[2], OrderType.Gather, 36, 0]]);
});

test("the depleted-ore relocation still reaches gems outside the ordinary home radius", () => {
    expect(fixture({ ore: 0, gemX: 50, tick: 6000 })).toHaveBeenCalledWith([1], OrderType.Gather, 50, 0);
});

const chronoOpening = { names: ["CMIN"], tick: 3000, storage: 20 };

test("a lone opening Chrono Miner works safe local ore before distant gems", () => {
    expect(fixture({ ...chronoOpening, idle: false })).not.toHaveBeenCalled();
    expect(fixture({ ...chronoOpening, repeat: true }).mock.calls).toEqual([[[1], OrderType.Gather, 6, 0]]);
});

test("opening Chrono miners keep nearby gems and loaded returns", () => {
    expect(fixture({ ...chronoOpening, nearbyGem: true })).toHaveBeenCalledWith([1], OrderType.Gather, 20, 0);
    expect(fixture({ ...chronoOpening, idle: false, cargo: 3 })).not.toHaveBeenCalled();
    expect(fixture({ ...chronoOpening, cargo: 7 })).not.toHaveBeenCalled();
});

test("the local Chrono route can cross a visible bridge and preserves existing bridge traversal", () => {
    expect(fixture({ ...chronoOpening, route: "bridge" })).toHaveBeenCalledWith([1], OrderType.Gather, 6, 0);
    expect(fixture({ ...chronoOpening, onBridge: true })).toHaveBeenCalledWith([1], OrderType.Gather, 36, 0);
});

test("the local route skips impossible node counts while allowing a diagonal at the limit", () => {
    expect(fixture({ ...chronoOpening, minerX: 22, route: "too-long" })).toHaveBeenCalledWith([1], OrderType.Gather, 36, 0);
    expect(fixture({ ...chronoOpening, minerX: 21, minerY: 15, route: "diagonal" })).toHaveBeenCalledWith([1], OrderType.Gather, 6, 0);
});

test("the local ore preference leaves injured Chrono Miners alone", () => {
    expect(fixture({ ...chronoOpening, health: 600 })).not.toHaveBeenCalled();
});

test("the ordinary Chrono gem route remains available without safe served opening ore", () => {
    for (const options of [{ ore: 19 }, { oreVisible: false }, { localThreat: true }, { ready: false },
        { route: "blocked" }, { route: "wrong-layer" }, { route: "hidden" }, { extraMiner: true }, { tick: 4200 }]) {
        expect(fixture({ ...chronoOpening, ...options })).toHaveBeenCalledWith([1], OrderType.Gather, 36, 0);
    }
});
