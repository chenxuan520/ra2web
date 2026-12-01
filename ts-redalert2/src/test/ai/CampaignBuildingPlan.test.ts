import { expect, test } from "bun:test";
import { ObjectType, QueueStatus, QueueType, Vector2 } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { BaseBuildingMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/baseBuildingMission";
import type { BrutalCampaignPlan } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/campaignPlan";

const refinery = { name: "GAREFN", type: ObjectType.Building, adjacent: 14, cost: 2000, refinery: true, freeUnit: "CMIN" };
const factory = { name: "GAWEAP", type: ObjectType.Building, adjacent: 12, cost: 2000, weaponsFactory: true };
const lab = { name: "GATECH", type: ObjectType.Building, adjacent: 12, cost: 2000 };
const power = { name: "GAPOWR", type: ObjectType.Building, adjacent: 12, cost: 800, power: 200 };
const bunker = { name: "GAPILL", type: ObjectType.Building, adjacent: 12, cost: 500 };
const development = (operation: "refinery" | "miner" | "factory" | "tech", reserveCredits = 0) =>
    ({ intent: "develop", development: operation, reserveCredits, incomePerTick: 0 } as const);
const defend = (reserveCredits = 0) => ({ intent: "defend", reserveCredits, incomePerTick: 0 } as const);

function fixture(existingRefineries = 2, existingFactories = 1) {
    const tile = (rx: number, ry: number) => ({ rx, ry, z: 0, id: `${rx},${ry}` });
    const places = [tile(12, 10), tile(24, 10), tile(24, 13)];
    const ore = { tile: tile(29, 11), ore: 15, gems: 0 };
    const building = (rules: { type: ObjectType } & Record<string, unknown>, rx: number, ry: number) => ({ type: rules.type, tile: tile(rx, ry),
        foundation: { width: 4, height: 3 }, rules: { ...rules, baseNormal: true } });
    const own = [building({ name: "GACNST", type: ObjectType.Building, constructionYard: true }, 20, 10),
        ...Array.from({ length: existingRefineries }, (_, i) => building(refinery, 16 + i * 8, 25)),
        ...Array.from({ length: existingFactories }, (_, i) => building(factory, 14 + i * 8, 21)),
        ...Array.from({ length: 4 }, () => building({ name: "CMIN", type: ObjectType.Vehicle, harvester: true }, 16, 24)),
        ...Array.from({ length: 4 }, () => building({ name: "MTNK", type: ObjectType.Vehicle }, 19, 18))];
    const enemies: typeof own = [];
    const hidden = new Set<string>();
    const invalid = new Set<string>();
    const player = { name: "bot", country: { name: "Americans" }, startLocation: new Vector2(20, 10),
        credits: 8000, power: { total: 400, drain: 120, isLowPower: false } };
    let tick = 9000;
    let pathCalls = 0;
    const game = {
        getCurrentTick: () => tick,
        generateRandom: () => 0.5,
        getPlayerData: () => player,
        getVisibleUnits: (_player: string, side: string, filter: (rules: object) => boolean = () => true) =>
            (side === "self" ? own : enemies).flatMap((object, id) => filter(object.rules) ? [side === "self" ? id : 1000 + id] : []),
        getGameObjectData: (id: number) => id < 1000 ? own[id] : enemies[id - 1000],
        getUnitData: (id: number) => id < 1000 ? own[id] : enemies[id - 1000],
        getBuildingPlacementData: () => ({ foundation: { width: 4, height: 3 } }),
        canPlaceBuilding: (_player: string, _name: string, position: { rx: number; ry: number }) =>
            places.some(place => place.rx === position.rx && place.ry === position.ry && !invalid.has(place.id)),
        mapApi: {
            getRealMapSize: () => ({ width: 64, height: 64 }), getTile: tile,
            getAllTilesResourceData: () => [ore], isVisibleTile: (t: { id: string }) => !hidden.has(t.id),
            isPassableTile: () => true,
            getTilesInRect: ({ x, y, width, height }: { x: number; y: number; width: number; height: number }) =>
                places.filter(t => t.rx >= x && t.ry >= y && t.rx < x + width && t.ry < y + height),
            findPath: (_speed: number, start: { tile: unknown }, end: { tile: unknown }) => {
                pathCalls++;
                return [start, end];
            },
        },
    };
    return { player, hidden, invalid, ore, pathCalls: () => pathCalls,
        threaten() { enemies.push(building({ name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true }, 23, 10)); },
        buildRadar() { own.push(building({ name: "GAAIRC", type: ObjectType.Building }, 50, 50)); },
        propose(options: object[], campaign?: BrutalCampaignPlan,
            status = QueueStatus.Idle, committed?: object, queue = QueueType.Structures, difficulty = "brutal") {
            tick += 2;
            return new BaseBuildingMission(queue, () => {}).onAiUpdate({ difficulty, game, campaign,
                matchAwareness: { getThreatCache: () => null }, player: { name: "bot", production: {
                    getAvailableObjects: () => options,
                    getQueueData: () => ({ status, items: committed ? [{ rules: committed }] : [] }),
                } },
            } as any);
        },
    };
}

test("a refinery operation defers other optional structures and proposes the verified short dock site", () => {
    const f = fixture(1);
    expect(f.propose([factory], development("refinery"))).toEqual({ type: "noop" });
    expect(f.propose([lab], development("refinery"))).toEqual({ type: "noop" });
    expect(f.propose([factory, lab, refinery], development("refinery"))).toMatchObject({
        type: "buildStructureAtLocation", rulesName: refinery.name, rx: 24, ry: 10,
    });
    expect(f.pathCalls()).toBeGreaterThan(0);
});

test("a planned refinery requires current visible ore and respects the chosen miner operation", () => {
    const f = fixture(1);
    expect(f.propose([refinery], development("miner"))).toEqual({ type: "noop" });
    f.hidden.add(f.ore.tile.id);
    expect(f.propose([refinery], development("refinery"))).toEqual({ type: "noop" });
});

test("eligible optional capacity and tech protect the cash reserve", () => {
    const f = fixture();
    expect(f.propose([factory, lab], defend())).toEqual({ type: "noop" });
    expect(f.propose([factory], development("factory", 6001))).toEqual({ type: "noop" });
    expect(f.propose([factory], development("factory", 6000))).toMatchObject({ rulesName: factory.name });
    expect(f.propose([lab], development("tech", 6001))).toEqual({ type: "noop" });
    expect(f.propose([lab], development("tech", 6000))).toMatchObject({ rulesName: lab.name });
});

test("a legal campaign refinery site reaches the shared ledger when income can fund the remaining reserve", () => {
    const f = fixture(1);
    f.player.credits = 2500;
    expect(f.propose([refinery], development("refinery", 700))).toEqual({ type: "noop" });
    expect(f.propose([refinery], { ...development("refinery", 700), incomePerTick: 0.5, developmentForecastTicks: 900 }))
        .toMatchObject({ rulesName: refinery.name, rx: 24, ry: 10 });
});

test.each([QueueStatus.Active, QueueStatus.OnHold, QueueStatus.Ready])("an existing lab request survives campaign changes in queue status %s", status => {
    const f = fixture();
    f.player.credits = 50;
    expect(f.propose([lab], development("refinery", 1200), status, lab)).toMatchObject({ rulesName: lab.name });
});

test("the plan keeps first and replacement structures, power and grounded emergency defenses available", () => {
    const f = fixture(0, 0);
    expect(f.propose([refinery], defend(8000))).toMatchObject({ rulesName: refinery.name });
    expect(fixture(1, 0).propose([factory], defend(8000))).toMatchObject({ rulesName: factory.name });

    f.player.power.isLowPower = true;
    f.player.power.drain = 600;
    expect(f.propose([power], defend(8000))).toMatchObject({ rulesName: power.name });
    f.threaten();
    expect(f.propose([bunker], defend(8000), QueueStatus.Idle, undefined, QueueType.Armory)).toMatchObject({ rulesName: bunker.name });
});

test("the shared campaign has no effect on normal structure proposals", () => {
    const f = fixture();
    const baseline = f.propose([factory], undefined, QueueStatus.Idle, undefined, QueueType.Structures, "normal");
    expect(baseline).toMatchObject({ rulesName: factory.name });
    expect(f.propose([factory], defend(8000), QueueStatus.Idle, undefined, QueueType.Structures, "normal")).toEqual(baseline);
});

test("the opening grid waits for load during development and keeps established power exceptions", () => {
    const f = fixture();
    f.player.power.total = 200;
    f.player.power.drain = 135;
    expect(f.propose([power], development("miner"))).toEqual({ type: "noop" });
    expect(f.propose([power])).toMatchObject({ rulesName: power.name });
    expect(f.propose([power], development("miner"), QueueStatus.Idle, undefined, QueueType.Structures, "normal"))
        .toMatchObject({ rulesName: power.name });
    expect(f.propose([power], { intent: "opening", reserveCredits: 0, incomePerTick: 0 })).toMatchObject({ rulesName: power.name });
    expect(f.propose([power], development("miner"), QueueStatus.Active, power)).toMatchObject({ rulesName: power.name });
    expect(f.propose([power], defend())).toMatchObject({ rulesName: power.name });

    const first = fixture(0, 0);
    first.player.power.total = 0;
    first.player.power.drain = 0;
    expect(first.propose([power], development("miner"))).toMatchObject({ rulesName: power.name });

    f.player.country.name = "French";
    f.buildRadar();
    expect(f.propose([power], development("miner"))).toMatchObject({ rulesName: power.name, priority: 58 });
    f.player.power.drain = 210;
    f.player.power.isLowPower = true;
    expect(f.propose([power], development("miner"))).toMatchObject({ rulesName: power.name, priority: 100 });
});

test("the funded resource transition requests its exact verified site without substituting an unrelated dock", () => {
    const f = fixture();
    const plan = { ...development("refinery", 700), developmentForecastTicks: 900, resourceTransition: {
        id: 9000, patch: new Vector2(29, 11), site: { name: refinery.name, tile: { rx: 12, ry: 10, z: 0 } as any },
    } };
    expect(f.propose([refinery], plan)).toMatchObject({ rulesName: refinery.name, rx: 12, ry: 10 });
    f.invalid.add("12,10");
    expect(f.propose([refinery], plan)).toEqual({ type: "noop" });
});
