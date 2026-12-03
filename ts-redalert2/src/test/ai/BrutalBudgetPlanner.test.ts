import { expect, test } from "bun:test";
import { ObjectType, QueueStatus, QueueType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { computeBrutalBudget } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/brutalBudgetPlanner";

type FakeUnit = {
    id: number;
    name: string;
    tile?: { rx: number; ry: number };
    hitPoints?: number;
    maxHitPoints?: number;
    rules: Record<string, unknown>;
};

type Opts = {
    own?: { name: string; hitPoints?: number; maxHitPoints?: number; tile?: { rx: number; ry: number } }[];
    enemy?: { name: string; tile?: { rx: number; ry: number } }[];
    credits?: number;
    power?: { total: number; drain: number; isLowPower: boolean };
    structuresQueueItems?: { name: string }[];
    structuresQueueStatus?: QueueStatus;
    vehiclesQueueItems?: { name: string }[];
    vehiclesQueueStatus?: QueueStatus;
    resources?: { tile: { rx: number; ry: number }; ore: number; gems: number }[];
    soviet?: boolean;
    tick?: number;
    mirror?: boolean;
};

const STRUCTURE_COSTS: Record<string, number> = { GAPOWR: 600, GAREFN: 2000, GAWEAP: 2000, GADEPT: 2000 };
const VEHICLE_COSTS: Record<string, number> = { CMIN: 1400, MTNK: 700 };

function scenario(opts: Opts) {
    let id = 0;
    const own: FakeUnit[] = (opts.own ?? []).map(u => ({
        id: ++id, name: u.name, tile: u.tile ?? { rx: 0, ry: 0 }, hitPoints: u.hitPoints, maxHitPoints: u.maxHitPoints,
        rules: { name: u.name,
            refinery: u.name === "GAREFN" || undefined, weaponsFactory: u.name === "GAWEAP" || undefined,
            harvester: u.name === "CMIN" || undefined, isSelectableCombatant: u.name === "MTNK" || undefined },
    }));
    const enemy: FakeUnit[] = (opts.enemy ?? []).map(u => ({
        id: ++id, name: u.name, tile: u.tile ?? { rx: 40, ry: 40 },
        rules: { name: u.name, isSelectableCombatant: true, type: ["MTNK", "HTNK", "FV", "HTK", "DRON", "APOC", "SREF", "MGTK", "TTNK", "TNKD"].includes(u.name) ? ObjectType.Vehicle : ObjectType.Infantry },
    }));
    const queueOf = (items?: { name: string }[], status?: QueueStatus) => ({
        status: status ?? QueueStatus.Idle,
        items: (items ?? []).map(item => ({ rules: { name: item.name, cost: STRUCTURE_COSTS[item.name] ?? VEHICLE_COSTS[item.name], type: undefined }, quantity: 1 })),
    });
    const availableOf = (t: QueueType) => (t === QueueType.Structures
        ? Object.entries(STRUCTURE_COSTS).map(([name, cost]) => ({ name, cost }))
        : Object.entries(VEHICLE_COSTS).map(([name, cost]) => ({ name, cost })));
    const game: any = {
        getCurrentTick: () => opts.tick ?? 9000,
        getVisibleUnits: (_name: string, relation: string, predicate = (_rules: any) => true) =>
            (relation === "self" ? own : enemy).filter(unit => predicate(unit.rules)).map(unit => unit.id),
        getUnitData: (unitId: number) => [...own, ...enemy].find(unit => unit.id === unitId),
        getGameObjectData: (unitId: number) => [...own, ...enemy].find(unit => unit.id === unitId),
        getPlayerData: () => ({
            name: "bot", startLocation: { x: 0, y: 0 }, credits: opts.credits ?? 1000,
            country: { name: opts.soviet ? "Russians" : "Americans" },
            power: opts.power ?? { total: 300, drain: 100, isLowPower: false },
        }),
        getPlayers: () => ["bot", "enemy"],
        areAlliedPlayers: () => !opts.mirror,
        mapApi: {
            getRealMapSize: () => ({ width: 80, height: 80 }),
            isVisibleTile: () => true,
            getAllTilesResourceData: () => opts.resources,
        },
    };
    if (opts.resources === undefined) delete game.mapApi.getAllTilesResourceData;
    const context: any = {
        game, difficulty: "brutal" as const,
        player: {
            name: "bot",
            production: {
                getQueueData: (t: QueueType) => (t === QueueType.Structures
                    ? queueOf(opts.structuresQueueItems, opts.structuresQueueStatus)
                    : queueOf(opts.vehiclesQueueItems, opts.vehiclesQueueStatus)),
                getAvailableObjects: availableOf,
            },
        },
    };
    return context;
}

const BASE = { own: [{ name: "GACNST" }, { name: "GAPILE" }, { name: "GAWEAP" }, { name: "GAREFN" }, { name: "GAREFN", tile: { rx: 2, ry: 3 } }] };

test("an unfed factory line forces a miner once liquidity covers the next tank", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 2500 }), undefined);
    expect(plan?.vehiclesName).toBe("CMIN");
});

test("development never cannibalizes the next tank's price", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 2400 }), undefined);
    expect(plan?.vehiclesName).toBeUndefined();
});

test("a broken mining line bypasses the tank reserve even when cash is short", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }], credits: 1500 }), undefined);
    expect(plan?.vehiclesName).toBe("CMIN");
});




test("before the stability window the budget stays out of the fight rhythm", () => {
    const plan = computeBrutalBudget(scenario({ tick: 2700, ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 4600 }), undefined);
    expect(plan).toBeUndefined();
});


test("exhausted mirror mining lines resume replacement after the clash window", () => {
    const own = [...BASE.own, { name: "CMIN" }, { name: "CMIN" }, { name: "MTNK" }, { name: "MTNK" }];
    const before = computeBrutalBudget(scenario({ tick: 9000, ...BASE, own, credits: 1200, mirror: true }), undefined);
    expect(before?.vehiclesName).toBeUndefined();
    const after = computeBrutalBudget(scenario({ tick: 10200, ...BASE, own, credits: 1200, mirror: true }), undefined);
    expect(after?.vehiclesName).toBe("CMIN");
});

test("mirror races hold big structures until miners carry the economy, then release the boom", () => {
    const starving = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" },
        { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }], credits: 5000, mirror: true }), undefined);
    expect(starving?.structuresName).toBeUndefined();
    const fed = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" },
        { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }, { name: "MTNK" }], credits: 5000, mirror: true }), undefined);
    expect(fed?.structuresName).toBeDefined();
});

test("a fed factory line leaves military production alone", () => {    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" }], credits: 2500 }), undefined);
    expect(plan?.vehiclesName).toBeUndefined();
});

test("the miner force alternates with armor starts instead of starving them", () => {
    const fed = scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 2500 });
    const afterMiner = computeBrutalBudget(fed, undefined, { lastVehicleStartName: "CMIN" });
    expect(afterMiner?.vehiclesName).toBeUndefined();
    const afterTank = computeBrutalBudget(fed, undefined, { lastVehicleStartName: "MTNK" });
    expect(afterTank?.vehiclesName).toBe("CMIN");
});

test("low power is delegated to the campaign power investment path, not planner-forced", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 2500,
        power: { total: 120, drain: 100, isLowPower: true } }), undefined);
    expect(plan?.structuresName).toBeUndefined();
    expect(plan?.vehiclesName).toBe("CMIN");
});

test("two wounded core vehicles summon a service depot", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own,
        { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" },
        { name: "MTNK", hitPoints: 120, maxHitPoints: 400 }, { name: "MTNK", hitPoints: 200, maxHitPoints: 400 }], credits: 3200 }), undefined);
    expect(plan?.structuresName).toBe("GADEPT");
});

test("a just-started miner pauses the next miner instead of the next tank", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own,
        { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" },
        { name: "MTNK", hitPoints: 120, maxHitPoints: 400 }, { name: "MTNK", hitPoints: 200, maxHitPoints: 400 }], credits: 3200 }), undefined,
        { lastVehicleStartName: "CMIN" });
    expect(plan?.vehiclesName).toBeUndefined();
    expect(plan?.structuresName).toBe("GADEPT");
});

test("a single factory with fed miners scales into a second factory", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own,
        { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" }], credits: 3400 }), undefined);
    expect(plan?.structuresName).toBe("GAWEAP");
});

test("visible unreachable ore brings another refinery", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own,
        { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" }, { name: "CMIN" }], credits: 3200,
        resources: Array.from({ length: 40 }, (_, index) => ({ tile: { rx: 12 + (index % 8), ry: Math.floor(index / 8) }, ore: 60, gems: 0 })) }), undefined);
    expect(plan?.structuresName).toBe("GAREFN");
});

test("no development forcing while defense owns the schedule", () => {
    const campaign: any = { intent: "defend", homeThreat: { asset: {}, position: {}, eta: 10, ground: 2, air: 0 }, reserveCredits: 0, incomePerTick: 0 };
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }] }), campaign);
    expect(plan).toBeUndefined();
});

test("the budget stays live across in-flight production cycles", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 2500,
        structuresQueueStatus: QueueStatus.Active, vehiclesQueueStatus: QueueStatus.Active }), undefined);
    expect(plan?.vehiclesName).toBe("CMIN");
});

test("no ore anywhere means no miner and no refinery", () => {
    const plan = computeBrutalBudget(scenario({ ...BASE, own: [...BASE.own, { name: "CMIN" }, { name: "CMIN" }], credits: 3400, resources: [] }), undefined);
    expect(plan?.vehiclesName).toBeUndefined();
    expect(plan?.structuresName).toBeUndefined();
});
