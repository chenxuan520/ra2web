import { expect, test } from "bun:test";
import { BuildStatus } from "@/game/gameobject/Building";
import { ObjectType, OrderType, QueueStatus, QueueType, SpeedType, Vector2, ZoneType } from "@/game/ai/thirdpartbot/builtIn/game-api";
import { ResourceTransitionPlanner } from "@/game/ai/thirdpartbot/builtIn/bot/logic/building/resourceTransition";
import { distributeBrutalMiners, type MinerOrderMemory } from "@/game/ai/thirdpartbot/builtIn/bot/logic/building/minerDistribution";
import { BrutalCampaignPlanner } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/campaignPlan";

const tile = (rx: number, ry: number) => ({ rx, ry, z: 0, id: `${rx},${ry}` });
const refineryRule = { name: "GAREFN", type: ObjectType.Building, adjacent: 20, cost: 100,
    refinery: true, baseNormal: true, freeUnit: "CMIN" };
const refinery = (id: number, rx: number, ry: number) => ({ id, owner: "bot", name: refineryRule.name,
    tile: tile(rx, ry), foundation: { width: 4, height: 3 }, rules: refineryRule,
    hitPoints: 1000, maxHitPoints: 1000, buildStatus: BuildStatus.Ready, isPoweredOn: true });

function fixture(fieldX = 13) {
    const planner = new ResourceTransitionPlanner();
    const resource = (rx: number, ore: number) => ({ tile: tile(rx, 1), ore, gems: 0 });
    const refineries = [refinery(100, 0, 0), refinery(101, 0, 12)];
    const miners = [1, 2].map(id => ({ id, name: "CMIN", owner: "bot", tile: tile(id === 1 ? 8 : 3, 1),
        hitPoints: 1000, maxHitPoints: 1000, canMove: true, isIdle: true, harvestedOre: 0, harvestedGems: 0,
        rules: { name: "CMIN", type: ObjectType.Vehicle, harvester: true, speedType: SpeedType.Track, storage: 20, dock: ["GAREFN"] } }));
    const [miner] = miners;
    const player = { name: "bot", startLocation: new Vector2(), credits: 500 };
    const resources = [resource(fieldX, 12), resource(fieldX + 1, 12)];
    const enemies: any[] = [];
    const visible = new Set<string>();
    const blocked = new Set<string>();
    const candidates = [tile(17, 0)];
    let tick = 6300;
    let forceNoReturn = false;
    const pathCalls: Array<[number, number]> = [];
    const game: any = {
        getCurrentTick: () => tick, getPlayerData: () => player,
        getVisibleUnits: (_player: string, relation: string, filter = (_rules: unknown) => true) =>
            (relation === "enemy" ? enemies : [...refineries, ...miners]).filter(object => filter(object.rules)).map(object => object.id),
        getUnitData: (id: number) => [...refineries, ...miners, ...enemies].find(object => object.id === id),
        getGameObjectData: (id: number) => [...refineries, ...miners, ...enemies].find(object => object.id === id),
        getBuildingPlacementData: () => ({ foundation: { width: 4, height: 3 } }),
        canPlaceBuilding: (_player: string, _name: string, t: { id: string }) => candidates.some(site => site.id === t.id) &&
            !refineries.some(ref => ref.tile.id === t.id),
        mapApi: {
            getTile: tile,
            isVisibleTile: (t: { id: string }) => !visible.has(t.id),
            isPassableTile: (t: { id: string }) => !blocked.has(t.id),
            getTilesInRect: () => candidates,
            getAllTilesResourceData: () => resources,
            getTileResourceData: (t: { id: string }) => resources.find(row => row.tile.id === t.id),
            findPath: (_speed: number, from: { tile: ReturnType<typeof tile> }, to: typeof from,
                options: { excludeNodes(node: typeof from): boolean }) => {
                pathCalls.push([from.tile.rx, to.tile.rx]);
                if (forceNoReturn && from.tile.rx >= fieldX && to.tile.rx < fieldX) return [];
                const steps = Math.max(Math.abs(from.tile.rx - to.tile.rx), Math.abs(from.tile.ry - to.tile.ry));
                const nodes = Array.from({ length: steps + 1 }, (_, n) => ({ tile: tile(
                    Math.round(from.tile.rx + (to.tile.rx - from.tile.rx) * n / Math.max(steps, 1)),
                    Math.round(from.tile.ry + (to.tile.ry - from.tile.ry) * n / Math.max(steps, 1))) }));
                return nodes.some(node => options.excludeNodes(node) || blocked.has(node.tile.id)) ? [] : nodes;
            },
        },
    };
    const orders: unknown[][] = [];
    const memory: MinerOrderMemory = new Map();
    return { planner, game, player, miners, miner, refineries, enemies, resources, visible, blocked, pathCalls, orders,
        noReturn: () => { forceNoReturn = true; },
        at(value: number, canBuild = false) {
            tick = value;
            return planner.update({ game, player: player as any, miners: miners as any, refineries: refineries as any, enemies,
                refineryRule: canBuild ? refineryRule as any : undefined }, true);
        },
        dispatch(plan: ReturnType<ResourceTransitionPlanner["update"]>, excluded?: number) {
            distributeBrutalMiners(game, player.name, { orderUnits: (...args) => orders.push(args) },
                miners as any, enemies, memory, excluded, plan);
        },
    };
}

test("a proven collective load commits just one miner and settles on the exact observed dock unload", () => {
    const f = fixture();
    const plan = f.at(6300);
    expect(plan?.gather).toEqual({ minerId: 1, tile: tile(13, 1) });
    expect(f.pathCalls).toContainEqual([4, 14]);
    expect(f.pathCalls).toContainEqual([14, 4]);
    f.dispatch(plan, f.miner.id);
    expect(f.orders).toEqual([]);

    f.dispatch(plan);
    f.dispatch(plan);
    expect(f.orders).toEqual([[[1], OrderType.Gather, 13, 1]]);
    f.miner.tile = tile(13, 1);
    f.miner.harvestedOre = 5;
    f.resources[0].ore = 7; // Existing cargo and remaining field now form the load.
    expect(f.at(6324)?.gather?.minerId).toBe(1);

    f.miner.tile = tile(4, 1);
    f.miner.harvestedOre = 0;
    expect(f.at(6348)?.gather?.minerId).toBe(1); // An exterior queue position isn't the unload cell.
    f.miner.harvestedOre = 20;
    f.miner.tile = tile(13, 1);
    expect(f.at(6372)).toBeDefined();
    f.miner.tile = tile(3, 1);
    f.miner.harvestedOre = 0;
    expect(f.at(6396)).toBeUndefined();
    expect(f.at(6576)).toBeUndefined();
});

test("a viable short existing dock and an unproved replacement both leave ordinary mining in charge", () => {
    const f = fixture();
    f.resources.push({ tile: tile(5, 1), ore: 20, gems: 0 });
    expect(f.at(6300)).toBeUndefined();
    expect(f.planner.candidateSite()).toBeUndefined();
    const inaccessible = fixture();
    inaccessible.noReturn();
    expect(inaccessible.at(6300)).toBeUndefined();
    const partlyAccessible = fixture();
    partlyAccessible.blocked.add("14,1");
    expect(partlyAccessible.at(6300)).toBeUndefined();
});

test("an observed hostile or a disconnected lane releases the operation before another gather", () => {
    const f = fixture();
    expect(f.at(6300)).toBeDefined();
    f.enemies.push({ id: 90, tile: tile(14, 2),
        rules: { type: ObjectType.Vehicle, name: "HTNK", isSelectableCombatant: true, primary: "120mm" } });
    expect(f.at(6324)).toBeUndefined();

    const broken = fixture();
    expect(broken.at(6300)).toBeDefined();
    broken.blocked.add("6,1");
    expect(broken.at(6324)).toBeUndefined();
});

test("a legal replacement site stays a proposal until funded and waits for its real ready dock", () => {
    const f = fixture(22);
    expect(f.at(6300, true)).toBeUndefined();
    expect(f.planner.candidateSite()).toMatchObject({ name: "GAREFN", tile: tile(17, 0) });
    const building = f.planner.fund(6300, 700);
    expect(building?.site?.tile).toEqual(tile(17, 0));
    expect(building?.gather).toBeUndefined();
    f.miners[0].tile = tile(21, 1);
    const future = refinery(102, 17, 0);
    future.buildStatus = BuildStatus.BuildUp;
    f.refineries.push(future);
    expect(f.at(6900, true)?.site?.tile).toEqual(tile(17, 0));
    expect(f.at(6924, true)?.gather).toBeUndefined();
    future.buildStatus = BuildStatus.Ready;
    expect(f.at(7020, true)?.gather).toEqual({ minerId: 1, tile: tile(22, 1) });

    const stolenRoute = fixture(22);
    expect(stolenRoute.at(6300, true)).toBeUndefined();
    expect(stolenRoute.planner.fund(6300, 700)).toBeDefined();
    stolenRoute.blocked.add("21,1");
    expect(stolenRoute.at(6900, true)).toBeUndefined();
});


test("the campaign uses its paid-project ledger to admit only an affordable exact transition", () => {
    const run = (credits: number, committed = false) => {
        const f = fixture(22);
        const tankRules = { name: "MTNK", cost: 700, type: ObjectType.Vehicle, buildTimeMultiplier: 1 };
        const extra: any[] = [
            { ...refinery(104, 0, 25), name: "GACNST", rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true } },
            { ...refinery(105, 5, 25), name: "GAWEAP", rules: { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true } },
            ...[106, 107].map(id => ({ id, name: "MTNK", rules: tankRules, tile: tile(6, 24),
                zone: ZoneType.Ground, hitPoints: 300, maxHitPoints: 300 })),
        ];
        Object.assign(f.player, { credits, country: { name: "Americans" }, power: { isLowPower: false } });
        const getVisibleUnits = f.game.getVisibleUnits;
        const getUnitData = f.game.getUnitData;
        f.game.getVisibleUnits = (player: string, side: string, filter = (_rules: any) => true) =>
            [...getVisibleUnits(player, side, filter), ...(side === "self" ? extra.filter(unit => filter(unit.rules)).map(unit => unit.id) : [])];
        f.game.getUnitData = (id: number) => getUnitData(id) ?? extra.find(unit => unit.id === id);
        f.game.getGameObjectData = f.game.getUnitData;
        const plan = new BrutalCampaignPlanner().update({ game: f.game, player: {
            name: "bot", production: { getAvailableObjects: () => [refineryRule, tankRules], getQueueData: (queue: QueueType) => {
                const items = committed && queue === QueueType.Structures
                    ? [{ rules: refineryRule, quantity: 1, creditsEach: 100, creditsSpent: 30 }] : [];
                return { items, status: items.length > 0 ? QueueStatus.Active : QueueStatus.Idle };
            } },
        } } as any);
        return plan;
    };
    expect(run(750).resourceTransition).toBeUndefined();
    expect(run(2000)).toMatchObject({ development: "refinery", resourceTransition: { site: { tile: tile(17, 0) } } });
    expect(run(2000, true)).toMatchObject({ development: "refinery" });
    expect(run(2000, true).resourceTransition).toBeUndefined();
});
