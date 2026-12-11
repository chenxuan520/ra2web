import { describe, expect, mock, test } from "bun:test";
import { BuildStatus } from "@/game/gameobject/Building";
import {
    AttackState,
    MovementZone,
    ObjectType,
    OrderType,
    QueueStatus,
    QueueType,
    SpeedType,
    Vector2,
    ZoneType,
} from "@/game/ai/thirdpartbot/builtIn/game-api";
import type { SupabotContext } from "@/game/ai/thirdpartbot/builtIn/bot/logic/common/context";
import { runAssetMicroDirector } from "@/game/ai/thirdpartbot/builtIn/bot/logic/common/assetMicroDirector";
import { BuiltInBot } from "@/game/ai/thirdpartbot/builtIn/bot/bot";
import { evaluateMcvRelocationPlan } from "@/game/ai/thirdpartbot/builtIn/bot/logic/common/utilityEngine";
import {
    applySurplusStructureStreamAndGovernor,
    getBunkerDownDefensePriority,
    getBrutalThirdRefineryBoost,
    hasUnservedExpansionAtConYard,
    injectBrutalRefineryBoomRequest,
    shouldStreamEssentialThirdMiner,
} from "@/game/ai/thirdpartbot/builtIn/bot/logic/building/brutalEconomyBoost";
import { distributeBrutalMiners } from "@/game/ai/thirdpartbot/builtIn/bot/logic/building/minerDistribution";
import { shouldHoldGrizzlyRazorBrawl } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/brutalAssaultBrain";
import {
    McvRelocateMission,
    McvRelocateMissionFactory,
} from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/mcvRelocateMission";
import {
    evacuateLiveDamagedMiners,
    MinerEscortMission,
} from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/minerEscortMission";
import { Mission, noop } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/mission";
import { MissionController } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { ActionBatcher } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";
import { evaluateTerrorDroneProductionPriority } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/terrorDroneMission";
import { computeBrutalBudget } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/brutalBudgetPlanner";
import { scoreDevelopmentOptions } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/brutalDecisionEngine";
import type { BrutalGameState } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/brutalGameStateModel";
import { BRUTAL_PARAMS } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/brutalParams";
import { BrutalCampaignPlanner } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/campaignPlan";
import { BRUTAL_TECH } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/nationalComposition";

function makeCampaignFixture(country: "Russians" | "Americans", oreXOffset: number) {
    const planner = new BrutalCampaignPlanner();
    const soviet = country === "Russians";
    const refName = soviet ? "NAREFN" : "GAREFN";
    const facName = soviet ? "NAWEAP" : "GAWEAP";
    const minerName = soviet ? "HARV" : "CMIN";
    const tankName = soviet ? "HTNK" : "MTNK";
    const techName = soviet ? "NATECH" : "GATECH";
    const player = { name: "bot", country: { name: country }, credits: 5200, startLocation: new Vector2(24, 24) };
    const hit = { rules: { damage: 90 }, projectileRules: { isAntiGround: true }, maxRange: 5 };
    const yard = {
        id: 1,
        name: soviet ? "NACNST" : "GACNST",
        type: ObjectType.Building,
        tile: { rx: 24, ry: 24 },
        buildStatus: BuildStatus.Ready,
        hitPoints: 1000,
        rules: { name: soviet ? "NACNST" : "GACNST", constructionYard: true },
    };
    const ref = {
        id: 2,
        name: refName,
        type: ObjectType.Building,
        tile: { rx: 24, ry: 20 },
        buildStatus: BuildStatus.Ready,
        hitPoints: 1000,
        rules: { name: refName, refinery: true, freeUnit: minerName, cost: 2000, buildTimeMultiplier: 1 },
    };
    const factory = {
        id: 3,
        name: facName,
        type: ObjectType.Building,
        tile: { rx: 27, ry: 26 },
        buildStatus: BuildStatus.Ready,
        hitPoints: 1000,
        rules: { name: facName, weaponsFactory: true, cost: 2000, buildTimeMultiplier: 1 },
    };
    const miner = {
        id: 4,
        name: minerName,
        type: ObjectType.Vehicle,
        tile: { rx: 26, ry: 22 },
        zone: ZoneType.Ground,
        hitPoints: 1000,
        harvestedOre: 0,
        harvestedGems: 0,
        rules: { name: minerName, harvester: true, cost: 1400, buildTimeMultiplier: 1 },
    };
    const tank = (id: number, rx: number, ry: number, name = tankName) => ({
        id,
        name,
        type: ObjectType.Vehicle,
        tile: { rx, ry },
        zone: ZoneType.Ground,
        hitPoints: 400,
        maxHitPoints: 400,
        primaryWeapon: hit,
        rules: {
            name,
            type: ObjectType.Vehicle,
            isSelectableCombatant: true,
            speed: 7,
            primary: "120mm",
            cost: 900,
            buildTimeMultiplier: 1,
        },
    });
    const own: any[] = [yard, ref, { ...ref, id: 12 }, factory, miner, { ...miner, id: 13 }, { ...miner, id: 14 }];
    for (let i = 0; i < 5; i++) own.push(tank(20 + i, 25 + i, 24));
    const techRule = { name: techName, cost: 2000, buildTimeMultiplier: 1 };
    const available = [ref.rules, factory.rules, miner.rules, tank(0, 0, 0).rules, techRule];
    const enemies: any[] = [];
    // Served home patch (~2,800g) + distant open patch (~2,800g at 24 + oreXOffset)
    const ore = [
        ...Array.from({ length: 14 }, (_, i) => ({
            tile: { rx: 22 + (i % 4), ry: 18 + Math.floor(i / 4) },
            ore: 8,
            gems: 0,
        })),
        ...Array.from({ length: 14 }, (_, i) => ({
            tile: { rx: 24 + oreXOffset + (i % 4), ry: 19 + Math.floor(i / 4) },
            ore: 8,
            gems: 0,
        })),
    ];
    let tick = 0;
    const context = {
        game: {
            getCurrentTick: () => tick,
            getPlayerData: () => player,
            getGeneralRules: () => ({ buildSpeed: 0.7, multipleFactory: 0.8 }),
            getBaseTickRate: () => 15,
            getVisibleUnits: (_name: string, owner: string, filter = (_rules: any) => true) =>
                (owner === "self" ? own : enemies).filter((unit) => filter(unit.rules)).map((unit) => unit.id),
            getUnitData: (id: number) => [...own, ...enemies].find((unit) => unit.id === id),
            mapApi: { getAllTilesResourceData: () => ore, isVisibleTile: () => true },
        },
        player: {
            name: player.name,
            production: {
                getAvailableObjects: () => available,
                getQueueData: () => ({ status: QueueStatus.Idle, items: [] }),
            },
        },
    } as unknown as SupabotContext;

    return {
        own,
        factory,
        miner,
        enemies,
        tank,
        at: (n: number) => {
            tick = n;
            return planner.update(context);
        },
    };
}

describe("Macro development and Soviet mirror safeguards", () => {
    test("BrutalCampaignPlanner avoids Soviet NATECH deadlock and unlocks 4th miner via 42-tile open ore", () => {
        // 1. Soviet must NOT lock campaign development onto NATECH against visible enemy HTNKs,
        //    whereas Allied unlocks GATECH against HTNKs.
        const sovietVsTanks = makeCampaignFixture("Russians", 55);
        sovietVsTanks.own.push(sovietVsTanks.tank(30, 29, 24));
        sovietVsTanks.enemies.push(sovietVsTanks.tank(50, 75, 75, "HTNK"));
        expect(sovietVsTanks.at(6000).development).not.toBe("tech");

        const alliedVsTanks = makeCampaignFixture("Americans", 55);
        alliedVsTanks.own.push(alliedVsTanks.tank(30, 29, 24));
        alliedVsTanks.enemies.push(alliedVsTanks.tank(50, 75, 75, "HTNK"));
        expect(alliedVsTanks.at(6000).development).toBe("tech");

        // 2. Open ore at 34 tiles (<= 42) unlocks Soviet 4th miner at tick >= 7200; ore at 52 tiles (> 42) does not.
        const mediumOpenOre = makeCampaignFixture("Russians", 34);
        expect(mediumOpenOre.at(7200).development).toBe("miner");
        const tooFarOpenOre = makeCampaignFixture("Russians", 52);
        expect(tooFarOpenOre.at(7200).development).not.toBe("miner");

        // 3. Urgent 2nd War Factory (factories === 1, miners === 4) beats 3rd Refinery.
        const fourMinersOneWf = makeCampaignFixture("Russians", 12);
        fourMinersOneWf.own.push({ ...fourMinersOneWf.miner, id: 15 });
        expect(fourMinersOneWf.at(7800).development).toBe("factory");
    });

    test("decision engine and budget planner prioritize 2nd factory and suppress siege depot forcing", () => {
        const costs = { minerCost: 1400, refineryCost: 2000, depotCost: 2000, factoryCost: 2000, tankCost: 900 };
        const baseState: BrutalGameState = {
            tick: 7500,
            credits: 3500,
            incomePerTick: 1,
            soviet: true,
            miners: 3,
            refineries: 2,
            factories: 1,
            depots: 0,
            oreAvailable: true,
            servedOreValue: 2600,
            openOreValue: 2000,
            armorCount: 5,
            infantryCount: 2,
            dogCount: 2,
            aaCount: 0,
            airCount: 0,
            damagedCoreCount: 2,
            damagedArmorValueEstimate: 1200,
            enemyArmorKnown: 4,
            enemyInfantryCount: 2,
            enemyAirKnown: 0,
            enemyMinerCount: 3,
            situation: { country: "Russians", own: {}, enemy: {} } as any,
        };
        const sovietFourthMiner = scoreDevelopmentOptions(baseState, costs);
        expect(sovietFourthMiner[0]?.kind).toBe("miner");

        const urgentFactory = scoreDevelopmentOptions({ ...baseState, miners: 4, factories: 1 }, costs);
        expect(urgentFactory.map((o) => o.kind)).toContain("factory");
        expect(urgentFactory.map((o) => o.kind)).not.toContain("depot");

        // computeBrutalBudget allows depot in peacetime with 2 wounded tanks, but blocks it under siege or enemyBallNear.
        const makeBudgetCtx = (enemyTile?: { rx: number; ry: number }) => {
            const own = [
                { id: 1, name: "NACNST", tile: { rx: 10, ry: 10 }, rules: { name: "NACNST" } },
                { id: 2, name: "NAWEAP", tile: { rx: 12, ry: 10 }, rules: { name: "NAWEAP", weaponsFactory: true } },
                { id: 12, name: "NAWEAP", tile: { rx: 16, ry: 10 }, rules: { name: "NAWEAP", weaponsFactory: true } },
                { id: 3, name: "NAREFN", tile: { rx: 10, ry: 14 }, rules: { name: "NAREFN", refinery: true } },
                { id: 4, name: "NAREFN", tile: { rx: 14, ry: 14 }, rules: { name: "NAREFN", refinery: true } },
                { id: 5, name: "HARV", tile: { rx: 10, ry: 16 }, rules: { name: "HARV", harvester: true } },
                { id: 6, name: "HARV", tile: { rx: 12, ry: 16 }, rules: { name: "HARV", harvester: true } },
                { id: 7, name: "HARV", tile: { rx: 14, ry: 16 }, rules: { name: "HARV", harvester: true } },
                { id: 11, name: "HARV", tile: { rx: 15, ry: 16 }, rules: { name: "HARV", harvester: true } },
                {
                    id: 8,
                    name: "HTNK",
                    tile: { rx: 16, ry: 16 },
                    hitPoints: 150,
                    maxHitPoints: 400,
                    rules: { name: "HTNK", isSelectableCombatant: true },
                },
                {
                    id: 9,
                    name: "HTNK",
                    tile: { rx: 17, ry: 16 },
                    hitPoints: 180,
                    maxHitPoints: 400,
                    rules: { name: "HTNK", isSelectableCombatant: true },
                },
                {
                    id: 10,
                    name: "HTNK",
                    tile: { rx: 18, ry: 16 },
                    hitPoints: 400,
                    maxHitPoints: 400,
                    rules: { name: "HTNK", isSelectableCombatant: true },
                },
            ];
            const enemies = enemyTile
                ? [
                      {
                          id: 99,
                          name: "HTNK",
                          tile: enemyTile,
                          rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
                      },
                  ]
                : [];
            const game: any = {
                getCurrentTick: () => 9500,
                getPlayers: () => ["bot", "enemy"],
                areAlliedPlayers: () => false,
                getPlayerData: (n: string) => ({
                    name: n,
                    isCombatant: true,
                    startLocation: n === "bot" ? new Vector2(10, 10) : new Vector2(80, 80),
                    credits: 4000,
                    country: { name: "Russians" },
                    power: { total: 400, drain: 150, isLowPower: false },
                }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "self" ? own : enemies).filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => [...own, ...enemies].find((u) => u.id === id),
                getGameObjectData: (id: number) => [...own, ...enemies].find((u) => u.id === id),
                mapApi: {
                    getRealMapSize: () => ({ width: 100, height: 100 }),
                    isVisibleTile: () => true,
                    getAllTilesResourceData: () => [{ tile: { rx: 10, ry: 18 }, ore: 30, gems: 0 }],
                },
            };
            return {
                game,
                difficulty: "brutal" as const,
                player: {
                    name: "bot",
                    production: {
                        getQueueData: () => ({ status: QueueStatus.Idle, items: [] }),
                        getAvailableObjects: (q: QueueType) =>
                            q === QueueType.Structures
                                ? [
                                      { name: "NAPOWR", cost: 600 },
                                      { name: "NAREFN", cost: 2000 },
                                      { name: "NAWEAP", cost: 2000 },
                                      { name: "NADEPT", cost: 800 },
                                  ]
                                : [
                                      { name: "HARV", cost: 1400 },
                                      { name: "HTNK", cost: 900 },
                                  ],
                    },
                },
            } as unknown as SupabotContext;
        };

        expect(computeBrutalBudget(makeBudgetCtx(undefined), undefined)?.structuresName).toBe("NADEPT");
        expect(computeBrutalBudget(makeBudgetCtx({ rx: 14, ry: 12 }), undefined)?.structuresName).toBeUndefined();
    });

    test("bunker-down enforces cooldown, credit floor, caps, and opening DRON skips Soviet mirrors", () => {
        const enemies = [1, 2, 3].map((id) => ({
            id: 100 + id,
            name: "HTNK",
            owner: "enemy",
            type: ObjectType.Vehicle,
            tile: { rx: 30 + id, ry: 30 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
        }));
        const game: any = {
            getCurrentTick: () => 5000,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({
                name: n,
                isCombatant: true,
                country: { name: "Russians" },
                startLocation: new Vector2(10, 10),
                credits: 800,
            }),
            getVisibleUnits: (n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") return enemies.filter((e) => pred(e.rules)).map((e) => e.id);
                if (n === "bot") return [1, 2].filter(() => pred({ refinery: true, harvester: true })).map((id) => id);
                return [];
            },
            getUnitData: (id: number) => enemies.find((e) => e.id === id) ?? { id, name: "HARV", tile: { rx: 10, ry: 12 }, rules: { harvester: true } },
            getGameObjectData: (id: number) => enemies.find((e) => e.id === id),
            mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true },
        };
        const player = { name: "bot", country: { name: "Russians" }, startLocation: new Vector2(10, 10), credits: 800 } as any;

        // Credit floor ($450) & commit lock & 270-tick cooldown & 3-standing / 6-match cap
        expect(getBunkerDownDefensePriority(game, player, 2, 0, 449, 5000, false)).toBe(0);
        expect(getBunkerDownDefensePriority(game, player, 2, 0, 500, 5000, false)).toBe(100);
        expect(getBunkerDownDefensePriority(game, player, 2, 0, 500, 5000, true)).toBe(100);
        expect(getBunkerDownDefensePriority(game, player, 2, 1, 500, 5100, true)).toBe(100); // stays active while committed
        expect(getBunkerDownDefensePriority(game, player, 2, 1, 500, 5150, false)).toBe(0); // cooling (<270t)
        expect(getBunkerDownDefensePriority(game, player, 2, 3, 500, 5400, false)).toBe(0); // standing max 3
        expect(getBunkerDownDefensePriority(game, player, 2, 1, 500, 5400, false)).toBe(100); // cooldown expired

        // Opening spider (DRON) stays off against pure Soviet mirrors, activates vs Allied miners.
        const droneGame = (enemyCountry: string): any => {
            const selfUnits = [
                { id: 1, name: "NAREFN", tile: { rx: 10, ry: 10 }, rules: { name: "NAREFN", refinery: true } },
                { id: 2, name: "NAREFN", tile: { rx: 12, ry: 10 }, rules: { name: "NAREFN", refinery: true } },
                { id: 3, name: "HARV", tile: { rx: 11, ry: 12 }, rules: { name: "HARV", harvester: true } },
                { id: 4, name: "HARV", tile: { rx: 13, ry: 12 }, rules: { name: "HARV", harvester: true } },
                { id: 5, name: "HTNK", tile: { rx: 15, ry: 12 }, rules: { name: "HTNK" } },
                { id: 6, name: "HTNK", tile: { rx: 16, ry: 12 }, rules: { name: "HTNK" } },
            ];
            return {
                getCurrentTick: () => 5000,
                getPlayers: () => ["bot", "enemy"],
                areAlliedPlayers: () => false,
                getPlayerData: (n: string) => ({
                    name: n,
                    isCombatant: true,
                    country: { name: n === "bot" ? "Russians" : enemyCountry },
                    startLocation: n === "bot" ? new Vector2(10, 10) : new Vector2(75, 10),
                    credits: 900,
                }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    rel === "enemy" ? [] : selfUnits.filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => selfUnits.find((u) => u.id === id),
                getGameObjectData: (id: number) => selfUnits.find((u) => u.id === id),
                mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true, getStartingLocations: () => [new Vector2(10, 10), new Vector2(75, 10)] },
            };
        };
        const pData = { name: "bot", country: { name: "Russians" }, startLocation: new Vector2(10, 10), credits: 900 } as any;
        expect(evaluateTerrorDroneProductionPriority(droneGame("Russians"), pData, 0, 0, false)).toBe(0);
        expect(evaluateTerrorDroneProductionPriority(droneGame("Americans"), pData, 0, 0, false)).toBeGreaterThan(0);
    });

    test("runAssetMicroDirector clears QueueStatus.Ready factory exit blockers outside footprint", () => {
        const orderUnits = mock(() => {});
        const wf = {
            id: 1,
            name: "NAWEAP",
            owner: "bot",
            type: ObjectType.Building,
            tile: { rx: 20, ry: 20, z: 0 },
            foundation: { width: 5, height: 3 },
            hitPoints: 1000,
            maxHitPoints: 1000,
            rules: { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true },
        };
        // Blocker at exact exitX=25, exitY=21 (non-idle combat tank), plus tank inside factory at rx=23 (< 25).
        const exitBlocker = {
            id: 10,
            name: "HTNK",
            owner: "bot",
            type: ObjectType.Vehicle,
            tile: { rx: 25, ry: 21, z: 0 },
            hitPoints: 400,
            maxHitPoints: 400,
            isIdle: false,
            isFiring: false,
            canMove: true,
            zone: ZoneType.Ground,
            rules: { name: "HTNK", type: ObjectType.Vehicle, speedType: SpeedType.Track, movementZone: MovementZone.Normal },
        };
        const insideRampUnit = { ...exitBlocker, id: 11, tile: { rx: 23, ry: 21, z: 0 } };
        const all = [wf, exitBlocker, insideRampUnit];
        const game: any = {
            getCurrentTick: () => 60,
            getPlayerData: () => ({ name: "bot", credits: 1500, country: { name: "Russians" } }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : all.filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => all.find((u) => u.id === id),
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                isPassableTile: () => true,
            },
        };
        runAssetMicroDirector(
            {
                game,
                difficulty: "brutal",
                player: {
                    name: "bot",
                    actions: { orderUnits },
                    production: { getQueueData: () => ({ status: QueueStatus.Ready, items: [{ rules: { name: "HTNK" } }] }) },
                },
                matchAwareness: { getMainRallyPoint: () => new Vector2(25, 21) },
            } as unknown as SupabotContext,
            () => {},
        );
        expect(orderUnits).toHaveBeenCalledTimes(1);
        const [orderedIds, orderType] = orderUnits.mock.calls[0] as any[];
        expect(orderedIds).toEqual([10]);
        expect(orderedIds).not.toContain(11);
        expect(orderType).toBe(OrderType.Move);
    });

    test("Soviet HARV counter-fires vs closing DRON, RazorBrawl scopes transit penalty, and formed vanguard closes on base", () => {
        // 1. Healthy Soviet HARV counter-fires at DRON within 7.5 tiles; injured (<55%) HARV docks at refinery.
        const makeMinerGame = (hp: number) => {
            const harv: any = {
                id: 5,
                name: "HARV",
                owner: "bot",
                type: ObjectType.Vehicle,
                tile: { rx: 20, ry: 20 },
                hitPoints: hp,
                maxHitPoints: 1000,
                canMove: true,
                rules: { name: "HARV", harvester: true, primary: "20mmRapid" },
                primaryWeapon: {
                    maxRange: 4,
                    rules: { damage: 25, rof: 20, burst: 1 },
                    projectileRules: { isAntiGround: true },
                    warheadRules: { verses: new Map([[0, 1]]) },
                },
            };
            const ref: any = {
                id: 1,
                name: "NAREFN",
                owner: "bot",
                type: ObjectType.Building,
                buildStatus: BuildStatus.Ready,
                hitPoints: 1000,
                maxHitPoints: 1000,
                tile: { rx: 10, ry: 10 },
                rules: { name: "NAREFN", refinery: true },
            };
            const dron: any = {
                id: 9,
                name: "DRON",
                owner: "enemy",
                type: ObjectType.Vehicle,
                zone: ZoneType.Ground,
                hitPoints: 100,
                maxHitPoints: 100,
                tile: { rx: 24, ry: 20 },
                rules: { name: "DRON", armor: 0, isSelectableCombatant: true },
            };
            const orderUnits = mock(() => {});
            const game: any = {
                getCurrentTick: () => 4500,
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "enemy" ? [dron] : [harv, ref]).filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => [harv, ref, dron].find((u) => u.id === id),
            };
            evacuateLiveDamagedMiners(game, "bot", { orderUnits }, [harv], [dron], 0.65, 10, 8, new Map());
            return orderUnits;
        };
        expect(makeMinerGame(800).mock.calls[0]).toEqual([[5], OrderType.Attack, 9]);
        expect(makeMinerGame(400).mock.calls[0]).toEqual([[5], OrderType.Dock, 1]);

        // 2. RazorBrawl long-march transit penalty applies when 1-WF Soviet marches >=56 tiles into 2-WF Soviet,
        //    not when WF parity holds or in cross-faction Americans:Russians.
        const makeMirrorGame = (ownWfs: number, enemyWfs: number, botCountry = "Russians", enemyCountry = "Russians"): any => {
            const ownB = Array.from({ length: ownWfs }, (_, i) => ({
                id: 1 + i,
                name: botCountry === "Russians" ? "NAWEAP" : "GAWEAP",
                owner: "bot",
                type: ObjectType.Building,
                hitPoints: 1000,
                maxHitPoints: 1000,
                tile: { rx: 10 + i, ry: 10 },
                rules: { name: botCountry === "Russians" ? "NAWEAP" : "GAWEAP", type: ObjectType.Building, weaponsFactory: true },
            }));
            const enFacName = enemyCountry === "Russians" ? "NAWEAP" : "GAWEAP";
            const enTankName = enemyCountry === "Russians" ? "HTNK" : "MTNK";
            const enTankHp = enemyCountry === "Russians" ? 400 : 300;
            const enB = Array.from({ length: enemyWfs }, (_, i) => ({
                id: 50 + i,
                name: enFacName,
                owner: "enemy",
                type: ObjectType.Building,
                hitPoints: 1000,
                maxHitPoints: 1000,
                tile: { rx: 80 + i, ry: 10 },
                rules: { name: enFacName, type: ObjectType.Building, weaponsFactory: true },
            }));
            const enTanks = Array.from({ length: 4 }, (_, i) => ({
                id: 70 + i,
                name: enTankName,
                owner: "enemy",
                type: ObjectType.Vehicle,
                zone: ZoneType.Ground,
                hitPoints: enTankHp,
                maxHitPoints: enTankHp,
                tile: { rx: 80, ry: 12 },
                rules: { name: enTankName, type: ObjectType.Vehicle, isSelectableCombatant: true },
            }));
            return {
                getCurrentTick: () => 8000,
                getPlayers: () => ["bot", "enemy"],
                areAlliedPlayers: () => false,
                getPlayerData: (n: string) => ({
                    name: n,
                    isCombatant: true,
                    country: { name: n === "bot" ? botCountry : enemyCountry },
                    startLocation: n === "bot" ? new Vector2(10, 10) : new Vector2(80, 10),
                }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "enemy" ? [...enB, ...enTanks] : ownB).filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => [...ownB, ...enB, ...enTanks].find((u) => u.id === id),
                getGameObjectData: (id: number) => [...ownB, ...enB, ...enTanks].find((u) => u.id === id),
                rulesApi: {
                    vehicleRules: {
                        get: (name: string) =>
                            name === "MTNK"
                                ? { strength: 300, primary: "105mm" }
                                : { strength: 400, primary: "120mm" },
                    },
                    getWeapon: (w: string) => ({ damage: w === "105mm" ? 65 : 90 }),
                },
                mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true },
            };
        };
        const fiveRhinos: any[] = Array.from({ length: 5 }, (_, i) => ({
            id: 200 + i,
            name: "HTNK",
            tile: { rx: 15, ry: 10 },
            hitPoints: 400,
            maxHitPoints: 400,
            primaryWeapon: { rules: { damage: 90 } },
        }));
        const sixGrizzlies: any[] = Array.from({ length: 6 }, (_, i) => ({
            id: 300 + i,
            name: "MTNK",
            tile: { rx: 15, ry: 10 },
            hitPoints: 300,
            maxHitPoints: 300,
            primaryWeapon: { rules: { damage: 65 } },
        }));
        expect(shouldHoldGrizzlyRazorBrawl(fiveRhinos, [], makeMirrorGame(1, 2), "bot")).toBe(true);
        expect(shouldHoldGrizzlyRazorBrawl(fiveRhinos, [], makeMirrorGame(2, 2), "bot")).toBe(false);
        expect(shouldHoldGrizzlyRazorBrawl(sixGrizzlies, [], makeMirrorGame(1, 2, "Americans", "Russians"), "bot")).toBe(false);
        // Distant Allied 1-WF mirror still holds hopeless 5-tank marches, while active in-contact clashes (<14t) do NOT inflate:
        const fiveGrizzlies = sixGrizzlies.slice(0, 5);
        expect(shouldHoldGrizzlyRazorBrawl(fiveGrizzlies, [], makeMirrorGame(1, 1, "Americans", "Americans"), "bot")).toBe(true);
        const closeAlliedEnemy = [
            {
                id: 71,
                name: "MTNK",
                owner: "enemy",
                type: ObjectType.Vehicle,
                zone: ZoneType.Ground,
                hitPoints: 300,
                maxHitPoints: 300,
                tile: { rx: 24, ry: 10 },
                rules: { name: "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
            } as any,
        ];
        expect(shouldHoldGrizzlyRazorBrawl(fiveGrizzlies, closeAlliedEnemy, makeMirrorGame(1, 1, "Americans", "Americans"), "bot")).toBe(false);
        const closeContactEnemy = [
            {
                id: 70,
                name: "HTNK",
                owner: "enemy",
                type: ObjectType.Vehicle,
                zone: ZoneType.Ground,
                hitPoints: 400,
                maxHitPoints: 400,
                tile: { rx: 24, ry: 10 },
                rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
            } as any,
        ];
        expect(shouldHoldGrizzlyRazorBrawl(fiveRhinos, closeContactEnemy, makeMirrorGame(1, 2), "bot")).toBe(false);

        // 3. Formed vanguard (>=3 tanks within 10t of front near distant objective) is NOT held by a lone home reinforcement.
        const params = BRUTAL_PARAMS.assault as typeof BRUTAL_PARAMS.assault & Record<string, number>;
        const prevCohesion = params.marchCohesion;
        params.marchCohesion = 1;
        try {
            const xs = [85, 84, 83, 50];
            const squadUnits = xs.map((rx, i) => ({
                id: i + 1,
                name: "HTNK",
                owner: "bot",
                type: ObjectType.Vehicle,
                tile: { rx, ry: 0, z: 0 },
                zone: ZoneType.Ground,
                rules: { name: "HTNK", isSelectableCombatant: true, speedType: SpeedType.Track, movementZone: MovementZone.Normal },
                hitPoints: 400,
                maxHitPoints: 400,
                canMove: true,
                isIdle: false,
                isFiring: false,
                attackState: AttackState.Idle,
                primaryWeapon: { maxRange: 6, minRange: 0, cooldownTicks: 0, rules: { damage: 90, rof: 60, burst: 1 }, projectileRules: { isAntiGround: true }, warheadRules: { verses: new Map([[0, 1]]) } },
            }));
            const cmds: any[][] = [];
            const squad = new CombatSquad(new Vector2(0, 0), new Vector2(100, 0), 15);
            const batcher = new ActionBatcher();
            const qGame: any = {
                getCurrentTick: () => 5000,
                getPlayerData: () => ({ startLocation: new Vector2(0, 0) }),
                getUnitData: (id: number) => squadUnits.find((u) => u.id === id),
                getVisibleUnits: () => squadUnits.map((u) => u.id),
                mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true },
            };
            const mission: any = {
                getUnitIds: () => squadUnits.map((u) => u.id),
                getUnitsMatchingByRule: () => squadUnits.map((u) => u.id),
                getCenterOfMass: () => new Vector2(75, 0),
                getMaxDistanceToCenterOfMass: () => 25,
                getUniqueName: () => "close-vanguard",
            };
            squad.onAiUpdate(
                { game: qGame, actionBatcher: batcher, difficulty: "brutal", player: { name: "bot" }, matchAwareness: { getHostilesNearPoint: () => [] } } as any,
                mission,
                () => {},
            );
            batcher.resolve({ orderUnits: (...args: any[]) => cmds.push(args) } as any, qGame.mapApi);
            expect(cmds.filter((c) => c[1] === OrderType.Stop)).toHaveLength(0);
        } finally {
            if (prevCohesion === undefined) delete params.marchCohesion;
            else params.marchCohesion = prevCohesion;
        }
    });

    test("tryInitialMcvDeploy defers to active mcvRelocate missions and MissionController retires legacy pack-up in brutal", () => {
        const orderUnits = mock(() => {});
        const mcv: any = {
            id: 55,
            name: "SMCV",
            tile: { rx: 20, ry: 20 },
            rules: { name: "SMCV", deploysInto: "NACNST" },
        };
        const game: any = {
            getCurrentTick: () => 8000,
            getGeneralRules: () => ({ baseUnit: ["AMCV", "SMCV"] }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "self" && pred(mcv.rules) ? [mcv.id] : [],
            getUnitData: (id: number) => (id === mcv.id ? mcv : undefined),
            getBuildingPlacementData: () => ({ foundationCenter: new Vector2(2, 2) }),
            canPlaceBuilding: () => true,
        };
        const bot = new BuiltInBot("bot", "Russians" as any);
        (bot as any).actionsApi = { orderUnits };

        let activeRelocate = true;
        (bot as any).missionController = {
            getMissions: () => [
                {
                    getUnitIds: () => [],
                    isActive: () => activeRelocate,
                    getUniqueName: () => "mcvRelocate_7800",
                },
            ],
        };
        (bot as any).tryInitialMcvDeploy(game);
        expect(orderUnits).toHaveBeenCalledTimes(0);

        activeRelocate = false;
        (bot as any).tryInitialMcvDeploy(game);
        expect(orderUnits).toHaveBeenCalledTimes(1);
        expect(orderUnits.mock.calls[0]).toEqual([[55], OrderType.DeploySelected]);

        orderUnits.mockClear();
        (bot as any).lastDeployAttemptTick = -9999;
        (bot as any).missionController = { getMissions: () => [{ getUnitIds: () => [] }] };
        (bot as any).tryInitialMcvDeploy(game);
        expect(orderUnits).toHaveBeenCalledTimes(1);

        const makePackMission = () => {
            class FakePack extends Mission<any> {
                _onAiUpdate() {
                    return noop();
                }
                getGlobalDebugText() {
                    return undefined;
                }
                getPriority() {
                    return 10000;
                }
            }
            const m = new FakePack("pack-up-1", () => {});
            const endSpy = mock((reason?: any) => Mission.prototype.endMission.call(m, reason));
            m.endMission = endSpy;
            return { m, endSpy };
        };
        const mcGame: any = { getVisibleUnits: () => [], getGameObjectData: () => undefined, mapApi: {} };

        const brutalCtrl = new MissionController(() => {});
        const brutalPack = makePackMission();
        brutalCtrl.addMission(brutalPack.m);
        brutalCtrl.onAiUpdate({
            difficulty: "brutal",
            game: mcGame,
            player: { name: "bot", actions: { orderUnits: () => {}, setUnitDebugText: () => {} } },
        } as any);
        expect(brutalPack.endSpy).toHaveBeenCalledWith("superseded-by-brutal-relocate");
        expect(brutalCtrl.getMissions()).toHaveLength(0);

        const normalCtrl = new MissionController(() => {});
        const normalPack = makePackMission();
        normalCtrl.addMission(normalPack.m);
        normalCtrl.onAiUpdate({
            difficulty: "normal",
            game: mcGame,
            player: { name: "bot", actions: { orderUnits: () => {}, setUnitDebugText: () => {} } },
        } as any);
        expect(normalPack.endSpy).toHaveBeenCalledTimes(0);
        expect(normalCtrl.getMissions()).toHaveLength(1);
    });

    test("evaluateMcvRelocationPlan enforces Windows A/B/C, >=3 miners, served-ore cap, distance, and enemy-half safety", () => {
        const buildRelocateGame = (opts: {
            botCountry?: string;
            enemyCountry?: string;
            harvesters?: number;
            factories?: number;
            refineries?: number;
            ownTanks?: number;
            enemyTanks?: number;
            credits?: number;
            localOre?: number;
            localPatchOre?: number;
            expPos?: [number, number];
            expGems?: number;
            expOre?: number;
            expServed?: boolean;
            pathLen?: number;
        }) => {
            const botCountry = opts.botCountry ?? "Americans";
            const enemyCountry = opts.enemyCountry ?? "Russians";
            const expPos = opts.expPos ?? [46, 20];
            const ownObjs: any[] = [
                {
                    id: 1,
                    name: botCountry === "Russians" ? "NACNST" : "GACNST",
                    owner: "bot",
                    type: ObjectType.Building,
                    hitPoints: 1000,
                    maxHitPoints: 1000,
                    tile: { rx: 20, ry: 20, z: 0 },
                    rules: { name: botCountry === "Russians" ? "NACNST" : "GACNST", type: ObjectType.Building, constructionYard: true },
                },
            ];
            for (let i = 0; i < (opts.refineries ?? 2); i++) {
                ownObjs.push({
                    id: 10 + i,
                    name: botCountry === "Russians" ? "NAREFN" : "GAREFN",
                    owner: "bot",
                    type: ObjectType.Building,
                    hitPoints: 1000,
                    maxHitPoints: 1000,
                    tile: { rx: 16 + i * 10, ry: 22, z: 0 },
                    rules: { name: botCountry === "Russians" ? "NAREFN" : "GAREFN", type: ObjectType.Building, refinery: true },
                });
            }
            for (let i = 0; i < (opts.factories ?? 1); i++) {
                ownObjs.push({
                    id: 20 + i,
                    name: botCountry === "Russians" ? "NAWEAP" : "GAWEAP",
                    owner: "bot",
                    type: ObjectType.Building,
                    hitPoints: 1000,
                    maxHitPoints: 1000,
                    tile: { rx: 14 + i * 4, ry: 14, z: 0 },
                    rules: { name: botCountry === "Russians" ? "NAWEAP" : "GAWEAP", type: ObjectType.Building, weaponsFactory: true },
                });
            }
            for (let i = 0; i < (opts.harvesters ?? 3); i++) {
                ownObjs.push({
                    id: 30 + i,
                    name: botCountry === "Russians" ? "HARV" : "CMIN",
                    owner: "bot",
                    type: ObjectType.Vehicle,
                    hitPoints: 1000,
                    maxHitPoints: 1000,
                    tile: { rx: 20, ry: 23, z: 0 },
                    rules: { name: botCountry === "Russians" ? "HARV" : "CMIN", type: ObjectType.Vehicle, harvester: true },
                });
            }
            for (let i = 0; i < (opts.ownTanks ?? 4); i++) {
                const tn = botCountry === "Russians" ? "HTNK" : "MTNK";
                ownObjs.push({
                    id: 50 + i,
                    name: tn,
                    owner: "bot",
                    type: ObjectType.Vehicle,
                    hitPoints: 400,
                    maxHitPoints: 400,
                    tile: { rx: 24, ry: 20, z: 0 },
                    rules: { name: tn, type: ObjectType.Vehicle, isSelectableCombatant: true },
                });
            }
            const enemyObjs: any[] = [];
            for (let i = 0; i < (opts.enemyTanks ?? 0); i++) {
                enemyObjs.push({
                    id: 200 + i,
                    name: "HTNK",
                    owner: "enemy",
                    type: ObjectType.Vehicle,
                    hitPoints: 400,
                    maxHitPoints: 400,
                    tile: { rx: 84, ry: 20, z: 0 },
                    rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
                });
            }
            const resTiles: any[] = [];
            if ((opts.localOre ?? 0) > 0) {
                let left = Math.ceil((opts.localOre ?? 0) / 25);
                for (let dx = 0; left > 0 && dx < 12; dx++) {
                    const take = Math.min(200, left);
                    resTiles.push({ tile: { rx: 14 + dx, ry: 26, z: 0 }, ore: take, gems: 0 });
                    left -= take;
                }
            }
            if ((opts.localPatchOre ?? 0) > 0) {
                let left = Math.ceil((opts.localPatchOre ?? 0) / 25);
                for (let dx = 0; left > 0 && dx < 15; dx++) {
                    const take = Math.min(200, left);
                    resTiles.push({ tile: { rx: 28 + dx, ry: 26, z: 0 }, ore: take, gems: 0 });
                    left -= take;
                }
            }
            const expTileUnits = Math.ceil((opts.expGems ?? 2400) / 50);
            if (expTileUnits > 0) {
                resTiles.push({ tile: { rx: expPos[0], ry: expPos[1], z: 0 }, ore: 0, gems: expTileUnits });
            }
            const expOreUnits = Math.ceil((opts.expOre ?? 0) / 25);
            if (expOreUnits > 0) {
                resTiles.push({ tile: { rx: expPos[0] + 1, ry: expPos[1], z: 0 }, ore: expOreUnits, gems: 0 });
            }
            if (opts.expServed) {
                ownObjs.push({
                    id: 19,
                    name: botCountry === "Russians" ? "NAREFN" : "GAREFN",
                    owner: "bot",
                    type: ObjectType.Building,
                    tile: { rx: expPos[0], ry: expPos[1] + 4, z: 0 },
                    rules: { refinery: true },
                });
            }
            const allObjs = [...ownObjs, ...enemyObjs];
            const pathLen = opts.pathLen ?? 12;
            const game: any = {
                getCurrentTick: () => 8400,
                getPlayers: () => ["bot", "enemy"],
                areAlliedPlayers: () => false,
                getPlayerData: (n: string) => ({
                    name: n,
                    isCombatant: true,
                    country: { name: n === "bot" ? botCountry : enemyCountry },
                    credits: opts.credits ?? 900,
                    startLocation: n === "bot" ? new Vector2(20, 20) : new Vector2(84, 20),
                }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "enemy" ? enemyObjs : ownObjs).filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => allObjs.find((o) => o.id === id),
                getGameObjectData: (id: number) => allObjs.find((o) => o.id === id),
                getUnitsInArea: () => [],
                getBuildingPlacementData: () => ({ foundation: { width: 4, height: 4 }, foundationCenter: new Vector2(2, 2) }),
                canPlaceBuilding: () => true,
                mapApi: {
                    getRealMapSize: () => ({ width: 110, height: 60 }),
                    getStartingLocations: () => [new Vector2(20, 20), new Vector2(84, 20)],
                    getTile: (rx: number, ry: number) =>
                        rx >= 0 && ry >= 0 && rx < 110 && ry < 60 ? { rx, ry, z: 0, landType: 0 } : undefined,
                    getTilesInRect: (rect: any) => {
                        const out = [];
                        for (let x = rect.x; x < rect.x + rect.width; x++) {
                            for (let y = rect.y; y < rect.y + rect.height; y++) {
                                out.push({ rx: x, ry: y, z: 0, landType: 0 });
                            }
                        }
                        return out;
                    },
                    isVisibleTile: () => true,
                    isPassableTile: () => true,
                    getAllTilesResourceData: () => resTiles,
                    getTileResourceData: (t: any) => resTiles.find((r) => r.tile.rx === t?.rx && r.tile.ry === t?.ry),
                    findPath: (_s: any, start: any, end: any) => {
                        const nodes = [start];
                        for (let k = 1; k < pathLen - 1; k++) nodes.push({ tile: { rx: start.tile?.rx ?? 20, ry: start.tile?.ry ?? 20 } });
                        nodes.push(end);
                        return nodes;
                    },
                },
            };
            return game;
        };

        // Window A: home ore depleting (<6k local, <15k served) with 3 miners & >=$700 (lateral safe patch)
        const gA = buildRelocateGame({ expPos: [20, 44], credits: 750, ownTanks: 4, harvesters: 3, localOre: 2000, expGems: 3600 });
        expect(evaluateMcvRelocationPlan(gA, gA.getPlayerData("bot"))).toBeDefined();

        // Served-ore cap blocks false depletion when >=15k ore remains served nearby (no qualifying gem patch)
        const gRichServed = buildRelocateGame({
            expPos: [20, 44],
            credits: 1200,
            ownTanks: 6,
            harvesters: 3,
            localOre: 1000,
            localPatchOre: 16000,
            expGems: 0,
            expOre: 2000,
        });
        expect(evaluateMcvRelocationPlan(gRichServed, gRichServed.getPlayerData("bot"))).toBeUndefined();

        // Window B: mirror crowded single patch requires >=4 miners and >=2 factories when servedSafeValue>=6000
        const gMirror1Wf = buildRelocateGame({
            botCountry: "Russians",
            enemyCountry: "Russians",
            expPos: [20, 46],
            harvesters: 4,
            factories: 1,
            ownTanks: 6,
            credits: 850,
            localOre: 7500,
        });
        expect(evaluateMcvRelocationPlan(gMirror1Wf, gMirror1Wf.getPlayerData("bot"))).toBeUndefined();
        const gMirror2Wf = buildRelocateGame({
            botCountry: "Russians",
            enemyCountry: "Russians",
            expPos: [20, 46],
            harvesters: 4,
            factories: 2,
            ownTanks: 6,
            credits: 850,
            localOre: 7500,
        });
        expect(evaluateMcvRelocationPlan(gMirror2Wf, gMirror2Wf.getPlayerData("bot"))).toBeDefined();

        // Window C: non-mirror 2-factory surplus expansion even with healthy local ore (>=6k)
        const gC = buildRelocateGame({
            expPos: [20, 44],
            factories: 2,
            harvesters: 3,
            credits: 1150,
            ownTanks: 6,
            localOre: 10000,
            expGems: 0,
            expOre: 2000,
        });
        expect(evaluateMcvRelocationPlan(gC, gC.getPlayerData("bot"))).toBeDefined();

        // Negative cases: <3 miners, low cash, outnumbered armor, distance > 42, forward enemy-half without armor lead
        expect(
            evaluateMcvRelocationPlan(
                buildRelocateGame({ expPos: [20, 44], harvesters: 2, credits: 1500, ownTanks: 6 }),
                buildRelocateGame({ harvesters: 2 }).getPlayerData("bot"),
            ),
        ).toBeUndefined();
        const gBroke = buildRelocateGame({ expPos: [20, 44], credits: 450, ownTanks: 5, localOre: 1000 });
        expect(evaluateMcvRelocationPlan(gBroke, gBroke.getPlayerData("bot"))).toBeUndefined();
        const gOutnumbered = buildRelocateGame({ expPos: [20, 44], credits: 1400, ownTanks: 4, enemyTanks: 5 });
        expect(evaluateMcvRelocationPlan(gOutnumbered, gOutnumbered.getPlayerData("bot"))).toBeUndefined();
        const gTooFar = buildRelocateGame({ expPos: [20, 65], credits: 1500, ownTanks: 6, factories: 2 });
        expect(evaluateMcvRelocationPlan(gTooFar, gTooFar.getPlayerData("bot"))).toBeUndefined();
        const gForwardNoLead = buildRelocateGame({
            expPos: [54, 20],
            credits: 1500,
            ownTanks: 6,
            enemyTanks: 4,
            factories: 2,
        });
        expect(evaluateMcvRelocationPlan(gForwardNoLead, gForwardNoLead.getPlayerData("bot"))).toBeUndefined();
    });

    test("McvRelocateMission disbands immediately on deploy, calls onAborted on fallback/timeout/death, and factory vetoes mirror threats and expires after 3600t", () => {
        const plan: any = {
            conyardId: 1,
            deployOrigin: { rx: 38, ry: 20 },
            deployCenter: new Vector2(40, 22),
            utilityGain: 150,
            reason: "natural-expansion",
            targetPatch: { id: "40_22", center: new Vector2(40, 22), tiles: [] },
        };
        const makeMissionEnv = (cyTile?: { rx: number; ry: number }, mcvAlive = true, tick = 8200) => {
            const onAborted = mock(() => {});
            const m = new McvRelocateMission("mcvRelocate_8000", plan, new Vector2(20, 20), [], 8000, () => {}, onAborted);
            (m as any).stage = "deploying";
            const cy = cyTile ? { id: 1, name: "NACNST", tile: cyTile, hitPoints: 1000, rules: { constructionYard: true } } : undefined;
            const mcv = mcvAlive ? { id: 2, name: "SMCV", tile: { rx: 30, ry: 20 }, hitPoints: 1000, maxHitPoints: 1000, rules: { name: "SMCV" } } : undefined;
            const game: any = {
                getCurrentTick: () => tick,
                getVisibleUnits: (_n: string, _r: string, pred: (r: any) => boolean) =>
                    [cy, mcv].filter((u): u is any => !!u && pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => [cy, mcv].find((u) => u?.id === id),
                getGameObjectData: (id: number) => [cy, mcv].find((u) => u?.id === id),
            };
            const ctx: any = {
                difficulty: "brutal",
                game,
                actionBatcher: new ActionBatcher(),
                player: { name: "bot", actions: { orderUnits: mock(() => {}) }, production: { getQueueData: () => ({ items: [] }) } },
            };
            const res = m._onAiUpdate(ctx);
            return { res, onAborted, ctx };
        };

        const atTarget = makeMissionEnv({ rx: 40, ry: 22 });
        expect(atTarget.res.type).toBe("disband");
        expect((atTarget.res as any).reason).toBe("deployed-at-expansion");
        expect(atTarget.onAborted).toHaveBeenCalledTimes(0);

        const atFallback = makeMissionEnv({ rx: 20, ry: 20 });
        expect(atFallback.res.type).toBe("disband");
        expect((atFallback.res as any).reason).toBe("deployed-fallback");
        expect(atFallback.onAborted).toHaveBeenCalledTimes(1);

        const timedOut = makeMissionEnv(undefined, true, 9600);
        expect(timedOut.res.type).toBe("disband");
        expect((timedOut.res as any).reason).toBe("relocate-timeout");
        expect(timedOut.onAborted).toHaveBeenCalledTimes(1);

        const dead = makeMissionEnv(undefined, false, 8200);
        expect(dead.res.type).toBe("disband");
        expect((dead.res as any).reason).toBe("mcv-destroyed");
        expect(dead.onAborted).toHaveBeenCalledTimes(1);

        // Factory: mirror race unbanned at 7800t, blocked when approaching enemy ball <= 44t, veto expires after 3600t
        let tick = 7800;
        let enemyDist = 30;
        const mirrorObjs: any[] = [
            { id: 1, name: "NACNST", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 20, z: 0 }, rules: { name: "NACNST", type: ObjectType.Building, constructionYard: true } },
            { id: 2, name: "NAREFN", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 16, ry: 22, z: 0 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } },
            { id: 3, name: "NAREFN", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 24, ry: 22, z: 0 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } },
            { id: 4, name: "NAWEAP", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 14, ry: 14, z: 0 }, rules: { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true } },
            ...[10, 11, 12, 13].map((id) => ({ id, name: "HARV", owner: "bot", type: ObjectType.Vehicle, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 22, z: 0 }, rules: { name: "HARV", type: ObjectType.Vehicle, harvester: true } })),
            ...[20, 21, 22, 23, 24, 25].map((id) => ({ id, name: "HTNK", owner: "bot", type: ObjectType.Vehicle, hitPoints: 400, maxHitPoints: 400, tile: { rx: 24, ry: 20, z: 0 }, rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } })),
        ];
        const mirrorRes = [{ tile: { rx: 20, ry: 44, z: 0 }, ore: 0, gems: 55 }];
        const fGame: any = {
            getCurrentTick: () => tick,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({
                name: n,
                isCombatant: true,
                country: { name: "Russians" },
                credits: 1600,
                startLocation: n === "bot" ? new Vector2(20, 20) : new Vector2(90, 20),
            }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") {
                    const en = [301, 302, 303].map((id, i) => ({
                        id,
                        name: "HTNK",
                        owner: "enemy",
                        type: ObjectType.Vehicle,
                        hitPoints: 400,
                        maxHitPoints: 400,
                        tile: { rx: 20 + enemyDist + i, ry: 20, z: 0 },
                        rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
                    }));
                    return en.filter((u) => pred(u.rules)).map((u) => u.id);
                }
                return mirrorObjs.filter((u) => pred(u.rules)).map((u) => u.id);
            },
            getUnitData: (id: number) => {
                if (id >= 301) {
                    return { id, name: "HTNK", owner: "enemy", type: ObjectType.Vehicle, hitPoints: 400, maxHitPoints: 400, tile: { rx: 20 + enemyDist + (id - 301), ry: 20, z: 0 }, rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } };
                }
                return mirrorObjs.find((o) => o.id === id);
            },
            getGameObjectData: (id: number) => mirrorObjs.find((o) => o.id === id),
            getUnitsInArea: () => [],
            getBuildingPlacementData: () => ({ foundation: { width: 4, height: 4 }, foundationCenter: new Vector2(2, 2) }),
            canPlaceBuilding: () => true,
            mapApi: {
                getRealMapSize: () => ({ width: 110, height: 60 }),
                getStartingLocations: () => [new Vector2(20, 20), new Vector2(90, 20)],
                getTile: (rx: number, ry: number) => (rx >= 0 && ry >= 0 && rx < 110 && ry < 60 ? { rx, ry, z: 0, landType: 0 } : undefined),
                getTilesInRect: (r: any) => Array.from({ length: r.width * r.height }, (_, k) => ({ rx: r.x + (k % r.width), ry: r.y + Math.floor(k / r.width), z: 0, landType: 0 })),
                isVisibleTile: () => true,
                isPassableTile: () => true,
                getAllTilesResourceData: () => mirrorRes,
                getTileResourceData: (t: any) => mirrorRes.find((r) => r.tile.rx === t?.rx && r.tile.ry === t?.ry),
                findPath: (_s: any, start: any, end: any) => [start, end],
            },
        };
        const factory = new McvRelocateMissionFactory();
        const ctrl = new MissionController(() => {});
        const donorUnits = [20, 21, 22, 23, 24, 25];
        const removeSpy = mock((id: number) => {
            const idx = donorUnits.indexOf(id);
            if (idx >= 0) donorUnits.splice(idx, 1);
        });
        const donor: any = { getUnitIds: () => donorUnits, removeUnit: removeSpy };
        const ctxF: any = {
            difficulty: "brutal",
            game: fGame,
            player: {
                name: "bot",
                production: { getQueueData: () => ({ status: QueueStatus.Idle, items: [] }) },
            },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        };

        // Enemy cluster within 44t blocks relocation
        factory.maybeCreateMissions(ctxF, ctrl, () => {}, donor);
        expect(ctrl.getMissions()).toHaveLength(0);

        // Enemy far away (>44t) allows mirror relocation at 7800t while keeping donorArmy >= 5
        tick = 7900;
        enemyDist = 70;
        factory.maybeCreateMissions(ctxF, ctrl, () => {}, donor);
        expect(ctrl.getMissions()).toHaveLength(1);
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(donorUnits.length).toBe(5);

        // Veto expiry check: active at +1000t, expired at +3600t
        (factory as any).vetoDest(fGame, plan);
        expect((factory as any).isDestVetoed(fGame, plan)).toBe(true);
        tick = 7900 + 3600;
        expect((factory as any).isDestVetoed(fGame, plan)).toBe(false);
    });

    test("conyardExpansion triggers BrutalCampaignPlanner and injectBrutalRefineryBoomRequest before 10800t, and distributeBrutalMiners migrates light miners", () => {
        // 1. Landed ConYard at unserved rich patch before 10800t with $600 cash
        const planner = new BrutalCampaignPlanner();
        const player: any = { name: "bot", country: { name: "Russians" }, credits: 600, startLocation: new Vector2(24, 24), power: { total: 400, drain: 150, isLowPower: false } };
        const yard: any = { id: 1, name: "NACNST", type: ObjectType.Building, tile: { rx: 52, ry: 24 }, foundation: { width: 4, height: 4 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "NACNST", type: ObjectType.Building, constructionYard: true, baseNormal: true } };
        const ref1: any = { id: 2, name: "NAREFN", type: ObjectType.Building, tile: { rx: 22, ry: 24 }, foundation: { width: 4, height: 3 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true, baseNormal: true, adjacent: 6, freeUnit: "HARV", cost: 2000, buildTimeMultiplier: 1 } };
        const ref2: any = { id: 12, name: "NAREFN", type: ObjectType.Building, tile: { rx: 24, ry: 28 }, foundation: { width: 4, height: 3 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true, baseNormal: true, adjacent: 6, freeUnit: "HARV", cost: 2000, buildTimeMultiplier: 1 } };
        const fac: any = { id: 3, name: "NAWEAP", type: ObjectType.Building, tile: { rx: 27, ry: 26 }, foundation: { width: 4, height: 3 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true, baseNormal: true, cost: 2000, buildTimeMultiplier: 1 } };
        const minRule = { name: "HARV", harvester: true, cost: 1400, buildTimeMultiplier: 1 };
        const tankRule = { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, cost: 900, buildTimeMultiplier: 1 };
        const units: any[] = [
            yard,
            ref1,
            ref2,
            fac,
            ...[4, 13, 14].map((id) => ({ id, name: "HARV", type: ObjectType.Vehicle, tile: { rx: 22, ry: 24 }, zone: ZoneType.Ground, hitPoints: 1000, harvestedOre: 0, harvestedGems: 0, rules: minRule })),
            ...[20, 21, 22, 23, 24].map((id) => ({ id, name: "HTNK", type: ObjectType.Vehicle, tile: { rx: 26, ry: 24 }, zone: ZoneType.Ground, hitPoints: 400, maxHitPoints: 400, rules: tankRule })),
        ];
        const ore = [
            ...Array.from({ length: 10 }, (_, i) => ({ tile: { rx: 22 + (i % 4), ry: 18 + Math.floor(i / 4), z: 0 }, ore: 8, gems: 0 })),
            ...Array.from({ length: 14 }, (_, i) => ({ tile: { rx: 58 + (i % 4), ry: 21 + Math.floor(i / 4), z: 0 }, ore: 8, gems: 0 })),
        ];
        const mapApi: any = {
            getRealMapSize: () => ({ width: 90, height: 60 }),
            getAllTilesResourceData: () => ore,
            getTileResourceData: (t: any) => ore.find((o) => o.tile.rx === t?.rx && o.tile.ry === t?.ry),
            getTilesInRect: (r: any) =>
                Array.from({ length: r.width * r.height }, (_, k) => {
                    const rx = r.x + (k % r.width);
                    const ry = r.y + Math.floor(k / r.width);
                    return { id: `${rx}_${ry}`, rx, ry, z: 0, landType: 0, rampType: 0, terrainType: 0 };
                }),
            getTile: (rx: number, ry: number) => ({ id: `${rx}_${ry}`, rx, ry, z: 0, landType: 0, rampType: 0, terrainType: 0 }),
            getObjectsOnTile: () => [],
            hasBridgeOnTile: () => false,
            isVisibleTile: () => true,
            isPassableTile: () => true,
            findPath: (_s: any, a: any, b: any) => [a, b],
        };
        const game: any = {
            getCurrentTick: () => 8400,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: () => player,
            getGeneralRules: () => ({ buildSpeed: 0.7, multipleFactory: 0.8 }),
            getBaseTickRate: () => 15,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                (rel === "self" ? units : []).filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => units.find((u) => u.id === id),
            getGameObjectData: (id: number) => units.find((u) => u.id === id),
            getBuildingPlacementData: () => ({ foundation: { width: 4, height: 3 }, foundationCenter: new Vector2(2, 1) }),
            canPlaceBuilding: () => true,
            mapApi,
            map: mapApi,
        };
        const prodApi = {
            getAvailableObjects: () => [ref1.rules, fac.rules, minRule, tankRule],
            getQueueData: () => ({ status: QueueStatus.Idle, items: [] }),
        };
        const context: any = { game, player: { name: "bot", production: prodApi } };

        expect(hasUnservedExpansionAtConYard(game, player)).toBe(true);
        expect(getBrutalThirdRefineryBoost(game, 2, 1, 3, 5, 600, false, player)).toBe(66);
        const requests = new Map<string, { priority: number; specificLocation: Vector2 | null }>();
        injectBrutalRefineryBoomRequest(game, player, prodApi as any, requests);
        expect(requests.get("NAREFN")?.priority).toBe(66);

        // Even with 4 harvesters on 1 WF (which normally prefers 2nd factory), conyardExpansion unlocks "refinery"
        units.push({ id: 15, name: "HARV", type: ObjectType.Vehicle, tile: { rx: 22, ry: 24 }, zone: ZoneType.Ground, hitPoints: 1000, harvestedOre: 0, harvestedGems: 0, rules: minRule });
        player.credits = 3500;
        const campaign = planner.update(context);
        expect(campaign?.development).toBe("refinery");

        // 2. distributeBrutalMiners pulls a light idle miner off a 2-miner nearly-dry patch (<1800) onto a 0-miner rich patch
        const orderMiners = mock(() => {});
        const oldPatchTiles = [{ tile: { rx: 20, ry: 20, z: 0 }, ore: 30, gems: 0 }]; // $750 < 1800
        const newPatchTiles = Array.from({ length: 4 }, (_, i) => ({ tile: { rx: 56 + i, ry: 20, z: 0 }, ore: 30, gems: 0 })); // $3000 >= 1200
        const minerUnits: any[] = [
            { id: 1, name: "HARV", owner: "bot", tile: { rx: 20, ry: 20 }, isIdle: false, isWarpedOut: false, hitPoints: 1000, maxHitPoints: 1000, harvestedOre: 8, harvestedGems: 0, rules: { name: "HARV", harvester: true, speedType: SpeedType.Track } },
            { id: 2, name: "HARV", owner: "bot", tile: { rx: 21, ry: 20 }, isIdle: true, isWarpedOut: false, hitPoints: 1000, maxHitPoints: 1000, harvestedOre: 0, harvestedGems: 0, rules: { name: "HARV", harvester: true, speedType: SpeedType.Track } },
            { id: 3, name: "HARV", owner: "bot", tile: { rx: 22, ry: 21 }, isIdle: false, isWarpedOut: false, hitPoints: 1000, maxHitPoints: 1000, harvestedOre: 5, harvestedGems: 0, rules: { name: "HARV", harvester: true, speedType: SpeedType.Track } },
        ];
        const refs: any[] = [
            { id: 10, name: "NAREFN", owner: "bot", tile: { rx: 14, ry: 20 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { refinery: true } },
            { id: 11, name: "NAREFN", owner: "bot", tile: { rx: 52, ry: 20 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { refinery: true } },
        ];
        const mGame: any = {
            getCurrentTick: () => 9500,
            getPlayerData: () => ({ name: "bot", startLocation: new Vector2(14, 20) }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                (rel === "enemy" ? [] : [...minerUnits, ...refs]).filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [...minerUnits, ...refs].find((u) => u.id === id),
            getGameObjectData: (id: number) => [...minerUnits, ...refs].find((u) => u.id === id),
            mapApi: {
                getAllTilesResourceData: () => [...oldPatchTiles, ...newPatchTiles],
                getTileResourceData: (t: any) => [...oldPatchTiles, ...newPatchTiles].find((p) => p.tile.rx === t?.rx && p.tile.ry === t?.ry),
                isVisibleTile: () => true,
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                findPath: (_s: any, a: any, b: any) => [a, b],
            },
        };
        distributeBrutalMiners(mGame, "bot", { orderUnits: orderMiners }, minerUnits, [], new Map());
        expect(orderMiners).toHaveBeenCalledTimes(1);
        expect(orderMiners.mock.calls[0][0]).toEqual([2]);
        expect(orderMiners.mock.calls[0][1]).toBe(OrderType.Gather);
        expect(orderMiners.mock.calls[0][2]).toBeGreaterThanOrEqual(56);
    });

    test("economy speedup prevents 5-miner 1-WF refinery hijack and gates Allied 3rd miner & multi-WF streaming cleanly", () => {
        // 1. scoreDevelopmentOptions: 5+ miners on 1 WF suppresses REFINERY so 2nd FACTORY wins; 4 miners still keeps REFINERY.
        const costs = { minerCost: 1400, refineryCost: 2000, depotCost: 2000, factoryCost: 2000, tankCost: 900 };
        const satBase: BrutalGameState = {
            tick: 9500,
            credits: 3500,
            incomePerTick: 1,
            soviet: true,
            miners: 5,
            refineries: 2,
            factories: 1,
            depots: 0,
            oreAvailable: true,
            servedOreValue: 4000,
            openOreValue: 5000,
            bestOpenPatch: { id: "open", center: new Vector2(55, 25), oreValue: 4000, gemValue: 0, distToRefinery: 12 } as any,
            armorCount: 6,
            infantryCount: 2,
            dogCount: 2,
            aaCount: 0,
            airCount: 0,
            damagedCoreCount: 0,
            damagedArmorValueEstimate: 0,
            enemyArmorKnown: 6,
            enemyInfantryCount: 0,
            enemyAirKnown: 0,
            enemyMinerCount: 4,
            situation: { country: "Russians", own: {}, enemy: {} } as any,
        };
        const satOptions = scoreDevelopmentOptions(satBase, costs);
        expect(satOptions.map((o) => o.kind)).not.toContain("refinery");
        expect(satOptions[0]?.kind).toBe("factory");

        const fourMinerOptions = scoreDevelopmentOptions({ ...satBase, miners: 4 }, costs);
        expect(fourMinerOptions.map((o) => o.kind)).toContain("refinery");

        // 2. shouldStreamEssentialThirdMiner: Allied vs Soviet unlocks at 7200t, core>=6, core>=visEnemyTanks, credits>=350;
        //    blocks when core===5, credits<350, outnumbered, or Allied mirror.
        const makeMinerStreamGame = (enemyFaction: "Russians" | "Americans", tick: number, credits: number, enemyTanks: number) => {
            const pData: any = {
                name: "bot",
                country: { name: "Americans" },
                credits,
                startLocation: new Vector2(20, 20),
                power: { total: 400, drain: 150, isLowPower: false },
            };
            const enemyUnits: any[] = [
                {
                    id: 900,
                    name: enemyFaction === "Russians" ? "NAWEAP" : "GAWEAP",
                    type: ObjectType.Building,
                    tile: { rx: 80, ry: 80 },
                    rules: { name: enemyFaction === "Russians" ? "NAWEAP" : "GAWEAP", weaponsFactory: true },
                },
                ...Array.from({ length: enemyTanks }, (_, i) => ({
                    id: 901 + i,
                    name: enemyFaction === "Russians" ? "HTNK" : "MTNK",
                    type: ObjectType.Vehicle,
                    tile: { rx: 75 + i, ry: 80 },
                    rules: { name: enemyFaction === "Russians" ? "HTNK" : "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
                })),
            ];
            return {
                playerData: pData,
                game: {
                    getCurrentTick: () => tick,
                    getPlayers: () => ["bot", "enemy"],
                    areAlliedPlayers: () => false,
                    getPlayerData: (n: string) => (n === "bot" ? pData : { name: "enemy", country: { name: enemyFaction } }),
                    getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                        (rel === "enemy" ? enemyUnits : []).filter((u) => pred(u.rules)).map((u) => u.id),
                    getUnitData: (id: number) => enemyUnits.find((u) => u.id === id),
                    getGameObjectData: (id: number) => enemyUnits.find((u) => u.id === id),
                } as any,
            };
        };
        const avsReady = makeMinerStreamGame("Russians", 7200, 350, 5);
        expect(shouldStreamEssentialThirdMiner(avsReady.game, avsReady.playerData, 2, 1, 2, 6, false, false)).toBe(true);
        expect(shouldStreamEssentialThirdMiner(avsReady.game, avsReady.playerData, 2, 1, 2, 5, false, false)).toBe(false);
        const avsPoor = makeMinerStreamGame("Russians", 7200, 349, 5);
        expect(shouldStreamEssentialThirdMiner(avsPoor.game, avsPoor.playerData, 2, 1, 2, 6, false, false)).toBe(false);
        const avsOutnumbered = makeMinerStreamGame("Russians", 7200, 900, 7);
        expect(shouldStreamEssentialThirdMiner(avsOutnumbered.game, avsOutnumbered.playerData, 2, 1, 2, 6, false, false)).toBe(false);
        const aaMirror = makeMinerStreamGame("Americans", 10000, 1200, 3);
        expect(shouldStreamEssentialThirdMiner(aaMirror.game, aaMirror.playerData, 2, 1, 2, 7, false, false)).toBe(false);

        // 3. injectBrutalRefineryBoomRequest & applySurplusStructureStreamAndGovernor:
        //    (a) early 2nd WF requires tick>=9300 & core>=5 & upfront cash; refuses t=8430 or core=4 or $800
        //    (b) >=10800t 5-miner $1300 core=4 overflow escapes 1 WF
        //    (c) 5-miner 2-WF 3rd WF requires $1500 start ($950 refused), pauses <$420, doesn't resume at $600, resumes at $720
        const makeBoomCtx = (opts: {
            tick: number;
            credits: number;
            factories: number;
            harvesters: number;
            ownTanks: number;
            enemyTanks: number;
            structStatus?: QueueStatus;
            structProgress?: number;
        }) => {
            const pData: any = {
                name: "bot",
                country: { name: "Russians" },
                credits: opts.credits,
                startLocation: new Vector2(20, 20),
                power: { total: 450, drain: 150, isLowPower: false },
            };
            const refRule = { name: "NAREFN", type: ObjectType.Building, refinery: true, baseNormal: true, adjacent: 6, cost: 2000, power: -50, freeUnit: "HARV" };
            const wfRule = { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true, baseNormal: true, adjacent: 6, cost: 2000, power: -25 };
            const tankRule = { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, cost: 900 };
            const harvRule = { name: "HARV", type: ObjectType.Vehicle, harvester: true, cost: 1400 };
            const selfUnits: any[] = [
                { id: 1, name: "NACNST", type: ObjectType.Building, tile: { rx: 20, ry: 20 }, foundation: { width: 4, height: 4 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "NACNST", type: ObjectType.Building, constructionYard: true, baseNormal: true, adjacent: 6 } },
                { id: 2, name: "NAREFN", type: ObjectType.Building, tile: { rx: 24, ry: 20 }, foundation: { width: 4, height: 3 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: refRule },
                { id: 3, name: "NAREFN", type: ObjectType.Building, tile: { rx: 20, ry: 25 }, foundation: { width: 4, height: 3 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: refRule },
                ...Array.from({ length: opts.factories }, (_, i) => ({
                    id: 10 + i, name: "NAWEAP", type: ObjectType.Building, tile: { rx: 28 + i * 5, ry: 24 }, foundation: { width: 4, height: 3 }, buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: wfRule,
                })),
                ...Array.from({ length: opts.harvesters }, (_, i) => ({
                    id: 20 + i, name: "HARV", type: ObjectType.Vehicle, tile: { rx: 22 + i, ry: 22 }, zone: ZoneType.Ground, hitPoints: 1000, rules: harvRule,
                })),
                ...Array.from({ length: opts.ownTanks }, (_, i) => ({
                    id: 40 + i, name: "HTNK", type: ObjectType.Vehicle, tile: { rx: 32 + i, ry: 22 }, zone: ZoneType.Ground, hitPoints: 400, maxHitPoints: 400, rules: tankRule,
                })),
            ];
            const enemyUnits: any[] = Array.from({ length: opts.enemyTanks }, (_, i) => ({
                id: 80 + i, name: "HTNK", type: ObjectType.Vehicle, tile: { rx: 75 + i, ry: 75 }, zone: ZoneType.Ground, hitPoints: 400, maxHitPoints: 400, rules: tankRule,
            }));
            const mapApi: any = {
                getRealMapSize: () => ({ width: 90, height: 60 }),
                getAllTilesResourceData: () => [{ tile: { rx: 22, ry: 18, z: 0 }, ore: 60, gems: 0 }],
                getTileResourceData: () => ({ ore: 60, gems: 0 }),
                getTilesInRect: (r: any) => Array.from({ length: r.width * r.height }, (_, k) => ({ id: `${r.x + (k % r.width)}_${r.y + Math.floor(k / r.width)}`, rx: r.x + (k % r.width), ry: r.y + Math.floor(k / r.width), z: 0, landType: 0, rampType: 0, terrainType: 0 })),
                getTile: (rx: number, ry: number) => ({ id: `${rx}_${ry}`, rx, ry, z: 0, landType: 0, rampType: 0, terrainType: 0 }),
                getObjectsOnTile: () => [],
                hasBridgeOnTile: () => false,
                isVisibleTile: () => true,
                isPassableTile: () => true,
                findPath: (_s: any, a: any, b: any) => [a, b],
            };
            const game: any = {
                getCurrentTick: () => opts.tick,
                getPlayers: () => ["bot", "enemy"],
                areAlliedPlayers: () => false,
                getPlayerData: (n: string) => (n === "bot" ? pData : { name: "enemy", country: { name: "Russians" }, startLocation: new Vector2(80, 50) }),
                getGeneralRules: () => ({ buildSpeed: 0.7, multipleFactory: 0.8 }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "self" ? selfUnits : enemyUnits).filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => [...selfUnits, ...enemyUnits].find((u) => u.id === id),
                getGameObjectData: (id: number) => [...selfUnits, ...enemyUnits].find((u) => u.id === id),
                getBuildingPlacementData: () => ({ foundation: { width: 4, height: 3 }, foundationCenter: new Vector2(2, 1) }),
                canPlaceBuilding: () => true,
                mapApi,
                map: mapApi,
            };
            const sStatus = opts.structStatus ?? QueueStatus.Idle;
            const sItems = sStatus === QueueStatus.Idle ? [] : [{ rules: wfRule, progress: opts.structProgress ?? 0.3 }];
            const prodApi: any = {
                getAvailableObjects: (q: QueueType) => (q === QueueType.Structures ? [wfRule, refRule] : q === QueueType.Vehicles ? [tankRule, harvRule] : []),
                getQueueData: (q: QueueType) => (q === QueueType.Structures ? { status: sStatus, items: sItems } : q === QueueType.Vehicles ? { status: QueueStatus.Active, items: [{ rules: tankRule, progress: 0.2 }] } : { status: QueueStatus.Idle, items: [] }),
            };
            const requests = new Map<string, { priority: number; specificLocation: Vector2 | null }>();
            injectBrutalRefineryBoomRequest(game, pData, prodApi, requests);
            const orders = new Map<QueueType, any>([
                [QueueType.Structures, { snapshot: prodApi.getQueueData(QueueType.Structures), admitted: sStatus === QueueStatus.Active }],
                [QueueType.Vehicles, { snapshot: prodApi.getQueueData(QueueType.Vehicles), admitted: true }],
            ]);
            const admitted = new Set<QueueType>(sStatus === QueueStatus.Active ? [QueueType.Structures, QueueType.Vehicles] : [QueueType.Vehicles]);
            applySurplusStructureStreamAndGovernor(
                game,
                pData,
                prodApi,
                { intent: "press" },
                [{ queue: QueueType.Structures, topItem: { unit: wfRule as any, priority: 68 } }],
                requests,
                orders,
                admitted,
                () => ({ rx: 28, ry: 24 }),
            );
            return { requests, orders, admitted };
        };

        // Too early (8430t) or low core (4 at 9300t) or low cash ($800 at 9300t) must NOT start 2nd WF
        expect(makeBoomCtx({ tick: 8430, credits: 2100, factories: 1, harvesters: 4, ownTanks: 5, enemyTanks: 6 }).admitted.has(QueueType.Structures)).toBe(false);
        expect(makeBoomCtx({ tick: 9300, credits: 2100, factories: 1, harvesters: 4, ownTanks: 4, enemyTanks: 6 }).admitted.has(QueueType.Structures)).toBe(false);
        expect(makeBoomCtx({ tick: 9300, credits: 800, factories: 1, harvesters: 4, ownTanks: 5, enemyTanks: 6 }).admitted.has(QueueType.Structures)).toBe(false);

        // At 9300t with 4 miners, 5 tanks, $2100 upfront, 2nd WF promotes & streams even 1 tank behind enemy
        const early2Wf = makeBoomCtx({ tick: 9300, credits: 2100, factories: 1, harvesters: 4, ownTanks: 5, enemyTanks: 6 });
        expect(early2Wf.requests.get("NAWEAP")?.priority).toBe(68);
        expect(early2Wf.admitted.has(QueueType.Structures)).toBe(true);

        // >= 10800t 5-miner $1300 core=4 overflow escapes 1 WF
        const overflow = makeBoomCtx({ tick: 10900, credits: 1300, factories: 1, harvesters: 5, ownTanks: 4, enemyTanks: 6 });
        expect(overflow.requests.get("NAWEAP")?.priority).toBe(68);
        expect(overflow.admitted.has(QueueType.Structures)).toBe(true);

        // 5-miner 2-WF 3rd WF: blocked at $950, allowed at $1500, pauses <$420, ignores miners>=5 at $600, resumes at $720
        expect(makeBoomCtx({ tick: 11400, credits: 950, factories: 2, harvesters: 5, ownTanks: 5, enemyTanks: 5 }).admitted.has(QueueType.Structures)).toBe(false);
        expect(makeBoomCtx({ tick: 11400, credits: 1500, factories: 2, harvesters: 5, ownTanks: 5, enemyTanks: 5 }).admitted.has(QueueType.Structures)).toBe(true);

        const pause3Wf = makeBoomCtx({ tick: 11800, credits: 400, factories: 2, harvesters: 5, ownTanks: 5, enemyTanks: 5, structStatus: QueueStatus.Active, structProgress: 0.3 });
        expect(pause3Wf.orders.get(QueueType.Structures)?.holdForFunding).toBe(true);
        expect(pause3Wf.admitted.has(QueueType.Structures)).toBe(false);

        const hold3Wf = makeBoomCtx({ tick: 11900, credits: 600, factories: 2, harvesters: 5, ownTanks: 5, enemyTanks: 5, structStatus: QueueStatus.OnHold, structProgress: 0.3 });
        expect(hold3Wf.admitted.has(QueueType.Structures)).toBe(false);

        const resume3Wf = makeBoomCtx({ tick: 12000, credits: 720, factories: 2, harvesters: 5, ownTanks: 5, enemyTanks: 5, structStatus: QueueStatus.OnHold, structProgress: 0.3 });
        expect(resume3Wf.orders.get(QueueType.Structures)?.holdForFunding).toBe(false);
        expect(resume3Wf.admitted.has(QueueType.Structures)).toBe(true);
    });

    test("behind-bunker firing cadence and escort/exit/MCV relocation guards stay intact", () => {
        const makeTank = (id: number, owner: string, name: "MTNK" | "HTNK", x: number, y: number, cooldownTicks = 0, hp?: number): any => {
            const maxHp = name === "HTNK" ? 400 : 300;
            const dmg = name === "HTNK" ? 90 : 65;
            const range = name === "HTNK" ? 5 : 5;
            return {
                id,
                name,
                owner,
                type: ObjectType.Vehicle,
                tile: { rx: x, ry: y, z: 0 },
                tileElevation: 0,
                zone: ZoneType.Ground,
                hitPoints: hp ?? maxHp,
                maxHitPoints: maxHp,
                canMove: true,
                isIdle: true,
                isFiring: false,
                attackState: AttackState.Idle,
                rules: {
                    name,
                    armor: 1,
                    type: ObjectType.Vehicle,
                    isSelectableCombatant: true,
                    speedType: SpeedType.Track,
                    movementZone: MovementZone.Normal,
                    primary: "105mm",
                },
                primaryWeapon: {
                    maxRange: range,
                    minRange: 0,
                    cooldownTicks,
                    rules: { name: "105mm", damage: dmg, rof: 60, burst: 1 },
                    projectileRules: { isAntiGround: true },
                    warheadRules: { verses: new Map([[0, 1], [1, 1]]) },
                },
            };
        };

        // 1. Behind-bunker body-block must NOT interrupt a loaded tank (`cooldownTicks = 0`) with Move!
        const bunker: any = {
            id: 5,
            name: "GAPILL",
            owner: "bot",
            type: ObjectType.Building,
            tile: { rx: 22, ry: 20, z: 0 },
            hitPoints: 400,
            maxHitPoints: 400,
            rules: { name: "GAPILL", type: ObjectType.Building, armor: 1 },
        };
        const loadedTank = makeTank(10, "bot", "MTNK", 21, 20, 0);
        const closeFoe = makeTank(91, "enemy", "MTNK", 24, 20);
        const bunkAll = [loadedTank, bunker, closeFoe];
        const bunkGame: any = {
            getCurrentTick: () => 7000,
            getPlayerData: () => ({ name: "bot", startLocation: new Vector2(10, 20) }),
            getUnitData: (id: number) => bunkAll.find((u) => u.id === id),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                (rel === "enemy" ? [closeFoe] : [loadedTank, bunker]).filter((u) => pred(u.rules)).map((u) => u.id),
            mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true, isVisibleTile: () => true },
        };
        const bunkBatcher = new ActionBatcher();
        const bunkCmds: any[][] = [];
        const squad2 = new CombatSquad(new Vector2(20, 20), new Vector2(20, 20), 15, true);
        squad2.onAiUpdate(
            {
                game: bunkGame,
                actionBatcher: bunkBatcher,
                difficulty: "brutal",
                player: { name: "bot" },
                matchAwareness: { getHostilesNearPoint: () => [{ unitId: closeFoe.id }] },
            } as any,
            {
                getUnitIds: () => [10],
                getUnitsMatchingByRule: () => [10],
                getCenterOfMass: () => new Vector2(21, 20),
                getMaxDistanceToCenterOfMass: () => 0,
                getUniqueName: () => "fieldArmy",
            } as any,
            () => {},
        );
        bunkBatcher.resolve({ orderUnits: (...args: any[]) => bunkCmds.push(args) } as any, bunkGame.mapApi);
        expect(bunkCmds.some((c) => c[1] === OrderType.Move)).toBe(false);
        expect(bunkCmds.some((c) => c[1] === OrderType.Attack && c[2] === 91)).toBe(true);

        // 2. MinerEscortMission must NOT peel FieldArmy tanks actively fighting >= 2 enemy tanks, while still peeling vs lone DRON
        const ownHarv: any = {
            id: 500,
            name: "HARV",
            owner: "bot",
            type: ObjectType.Vehicle,
            tile: { rx: 15, ry: 20, z: 0 },
            hitPoints: 1000,
            maxHitPoints: 1000,
            canMove: true,
            zone: ZoneType.Ground,
            rules: { name: "HARV", type: ObjectType.Vehicle, harvester: true },
        };
        const donorFront = [501, 502, 503].map((id, i) => makeTank(id, "bot", "HTNK", 45, 19 + i));
        const droneRaider: any = {
            id: 600,
            name: "DRON",
            owner: "enemy",
            type: ObjectType.Vehicle,
            tile: { rx: 18, ry: 20, z: 0 },
            hitPoints: 100,
            maxHitPoints: 100,
            canMove: true,
            zone: ZoneType.Ground,
            rules: { name: "DRON", type: ObjectType.Vehicle, isSelectableCombatant: true, primary: "DroneJump" },
        };
        const frontEnemies = [
            makeTank(601, "enemy", "HTNK", 48, 20),
            makeTank(602, "enemy", "HTNK", 48, 22),
        ];
        let activeEscortEnemies: any[] = [droneRaider, ...frontEnemies];
        const escortDonorIds = donorFront.map((t) => t.id);
        const escortRemoveSpy = mock((id: number) => {
            const idx = escortDonorIds.indexOf(id);
            if (idx >= 0) escortDonorIds.splice(idx, 1);
        });
        const escortDonor: any = {
            getUnitIds: () => escortDonorIds,
            getUnits: () => donorFront.filter((t) => escortDonorIds.includes(t.id)),
            removeUnit: escortRemoveSpy,
            getInterceptionTargetId: () => undefined,
        };
        const escortCtrl = new MissionController(() => {});
        const escortMission = new MinerEscortMission(escortCtrl, () => escortDonor, () => {});
        const escortCtx: any = {
            difficulty: "brutal",
            game: {
                getCurrentTick: () => 9000,
                getPlayerData: () => ({ name: "bot", startLocation: new Vector2(12, 20) }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "enemy" ? activeEscortEnemies : [ownHarv, ...donorFront])
                        .filter((u) => pred(u.rules))
                        .map((u) => u.id),
                getUnitData: (id: number) => [ownHarv, ...donorFront, ...activeEscortEnemies].find((u) => u.id === id),
            },
            player: { name: "bot", actions: { orderUnits: () => {} } },
            actionBatcher: new ActionBatcher(),
        };
        const resDuringClash = escortMission._onAiUpdate(escortCtx);
        expect(resDuringClash.type).toBe("noop");
        expect(escortRemoveSpy).toHaveBeenCalledTimes(0);

        activeEscortEnemies = [droneRaider];
        const resLoneDrone = escortMission._onAiUpdate(escortCtx);
        expect(resLoneDrone.type).toBe("requestSpecific");
        expect(escortRemoveSpy).toHaveBeenCalledTimes(1);

        // 3. McvRelocateMission preserves donorArmy >= knownEnemyTanks and releases escorts immediately on emergencyDeploy
        const relPlan: any = {
            conyardId: 1,
            deployOrigin: { rx: 38, ry: 20 },
            deployCenter: new Vector2(40, 22),
            utilityGain: 150,
            reason: "natural-expansion",
            targetPatch: { id: "40_22", center: new Vector2(40, 22), tiles: [] },
        };
        const mcvDamaged: any = {
            id: 2,
            name: "SMCV",
            owner: "bot",
            tile: { rx: 28, ry: 20, z: 0 },
            hitPoints: 500,
            maxHitPoints: 1000,
            rules: { name: "SMCV", deploysInto: "NACNST" },
        };
        const relEscort = makeTank(3, "bot", "HTNK", 28, 21);
        const relMission = new McvRelocateMission("mcvRelocate_8100", relPlan, new Vector2(20, 20), [3], 8100, () => {});
        (relMission as any).stage = "transit";
        (relMission as any).mcvId = 2;
        relMission.addUnit(2);
        relMission.addUnit(3);
        const relRes = relMission._onAiUpdate({
            difficulty: "brutal",
            game: {
                getCurrentTick: () => 8120,
                getPlayerData: () => ({ name: "bot", startLocation: new Vector2(20, 20) }),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "self" ? [mcvDamaged, relEscort] : []).filter((u) => pred(u.rules)).map((u) => u.id),
                getUnitData: (id: number) => [mcvDamaged, relEscort].find((u) => u.id === id),
                getGameObjectData: (id: number) => [mcvDamaged, relEscort].find((u) => u.id === id),
                getBuildingPlacementData: () => ({ foundation: { width: 4, height: 4 }, foundationCenter: new Vector2(2, 2) }),
                canPlaceBuilding: () => true,
                mapApi: { getRealMapSize: () => ({ width: 80, height: 50 }), getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isVisibleTile: () => true, isPassableTile: () => true },
            },
            actionBatcher: new ActionBatcher(),
            player: { name: "bot", actions: { orderUnits: () => {} }, production: { getQueueData: () => ({ items: [] }) } },
        } as any);
        expect(relRes.type).toBe("releaseUnits");
        expect((relRes as any).unitIds).toEqual([3]);

        // Factory donor-army guard: 6 donor tanks vs 6 distant visible enemy tanks retains all 6 in donorArmy
        const relObjs: any[] = [
            { id: 1, name: "NACNST", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 20, z: 0 }, rules: { name: "NACNST", type: ObjectType.Building, constructionYard: true } },
            { id: 2, name: "NAREFN", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 16, ry: 22, z: 0 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } },
            { id: 3, name: "NAREFN", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 24, ry: 22, z: 0 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } },
            { id: 4, name: "NAWEAP", owner: "bot", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 14, ry: 14, z: 0 }, rules: { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true } },
            ...[10, 11, 12, 13].map((id) => ({ id, name: "HARV", owner: "bot", type: ObjectType.Vehicle, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 22, z: 0 }, rules: { name: "HARV", type: ObjectType.Vehicle, harvester: true } })),
            ...[20, 21, 22, 23, 24, 25].map((id) => ({ id, name: "HTNK", owner: "bot", type: ObjectType.Vehicle, hitPoints: 400, maxHitPoints: 400, tile: { rx: 24, ry: 20, z: 0 }, rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } })),
        ];
        const relEnObjs: any[] = [301, 302, 303, 304, 305, 306].map((id, i) => ({
            id,
            name: "HTNK",
            owner: "enemy",
            type: ObjectType.Vehicle,
            hitPoints: 400,
            maxHitPoints: 400,
            tile: { rx: 90 + (i % 2), ry: 20 + Math.floor(i / 2), z: 0 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
        }));
        const relPatch = [{ tile: { rx: 20, ry: 44, z: 0 }, ore: 0, gems: 55 }];
        const relFactoryGame: any = {
            getCurrentTick: () => 8200,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({
                name: n,
                isCombatant: true,
                country: { name: "Russians" },
                credits: 1600,
                startLocation: n === "bot" ? new Vector2(20, 20) : new Vector2(90, 20),
            }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                (rel === "enemy" ? relEnObjs : relObjs).filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [...relObjs, ...relEnObjs].find((o) => o.id === id),
            getGameObjectData: (id: number) => [...relObjs, ...relEnObjs].find((o) => o.id === id),
            getUnitsInArea: () => [],
            getBuildingPlacementData: () => ({ foundation: { width: 4, height: 4 }, foundationCenter: new Vector2(2, 2) }),
            canPlaceBuilding: () => true,
            mapApi: {
                getRealMapSize: () => ({ width: 110, height: 60 }),
                getStartingLocations: () => [new Vector2(20, 20), new Vector2(90, 20)],
                getTile: (rx: number, ry: number) => (rx >= 0 && ry >= 0 && rx < 110 && ry < 60 ? { rx, ry, z: 0, landType: 0 } : undefined),
                getTilesInRect: (r: any) => Array.from({ length: r.width * r.height }, (_, k) => ({ rx: r.x + (k % r.width), ry: r.y + Math.floor(k / r.width), z: 0, landType: 0 })),
                isVisibleTile: () => true,
                isPassableTile: () => true,
                getAllTilesResourceData: () => relPatch,
                getTileResourceData: (t: any) => relPatch.find((r) => r.tile.rx === t?.rx && r.tile.ry === t?.ry),
                findPath: (_s: any, start: any, end: any) => [start, end],
            },
        };
        const donorIds6 = [20, 21, 22, 23, 24, 25];
        const donorRemoveMock = mock((id: number) => {
            const idx = donorIds6.indexOf(id);
            if (idx >= 0) donorIds6.splice(idx, 1);
        });
        const relFactory = new McvRelocateMissionFactory();
        const relCtrl = new MissionController(() => {});
        relFactory.maybeCreateMissions(
            {
                difficulty: "brutal",
                game: relFactoryGame,
                player: { name: "bot", production: { getQueueData: () => ({ status: QueueStatus.Idle, items: [] }) } },
                matchAwareness: { getHostilesNearPoint2d: () => [] },
            } as any,
            relCtrl,
            () => {},
            { getUnitIds: () => donorIds6, removeUnit: donorRemoveMock } as any,
        );
        expect(relCtrl.getMissions()).toHaveLength(1);
        expect(donorRemoveMock).toHaveBeenCalledTimes(0);
        expect(donorIds6).toHaveLength(6);
    });

    test("imminent-shooter committedDamage and mid-reload target hold avoid target thrashing", () => {
        const makeRhino = (
            id: number,
            owner: string,
            rx: number,
            ry: number,
            hp = 400,
            cooldownTicks = 0,
            attackState: any = AttackState.Idle,
            dmg = 90,
        ): any => ({
            id,
            name: "HTNK",
            owner,
            type: ObjectType.Vehicle,
            tile: { rx, ry, z: 0 },
            tileElevation: 0,
            zone: ZoneType.Ground,
            hitPoints: hp,
            maxHitPoints: 400,
            canMove: true,
            isIdle: true,
            isFiring: attackState === AttackState.Firing,
            attackState,
            rules: {
                name: "HTNK",
                armor: 1,
                type: ObjectType.Vehicle,
                isSelectableCombatant: true,
                speedType: SpeedType.Track,
                movementZone: MovementZone.Normal,
                primary: "120mm",
            },
            primaryWeapon: {
                maxRange: 5,
                minRange: 0,
                cooldownTicks,
                rules: { name: "120mm", damage: dmg, rof: 60, burst: 1 },
                projectileRules: { isAntiGround: true },
                warheadRules: { verses: new Map([[0, 1], [1, 1]]) },
            },
        });

        // 1. Reloading low-ID tanks (cooldown=50) must NOT steal committedDamage slots from a loaded high-ID tank (cooldown=0)
        const reload1 = makeRhino(101, "bot", 20, 20, 400, 50);
        const reload2 = makeRhino(102, "bot", 20, 21, 400, 50);
        const loadedHighId = makeRhino(105, "bot", 20, 22, 400, 0);
        const woundedEnemy = makeRhino(201, "enemy", 24, 21, 130, 0);
        const healthyEnemy = makeRhino(202, "enemy", 24, 20, 400, 0);
        const runSquadStep = (ownUnits: any[], enemyUnits: any[], existingSquad?: CombatSquad, tick = 6000) => {
            const all = [...ownUnits, ...enemyUnits];
            const cmds: any[][] = [];
            const batcher = new ActionBatcher();
            const squad = existingSquad ?? new CombatSquad(new Vector2(20, 21), new Vector2(24, 21), 20);
            const g: any = {
                getCurrentTick: () => tick,
                getPlayerData: () => ({ name: "bot", startLocation: new Vector2(10, 21) }),
                getUnitData: (id: number) => all.find((u) => u.id === id),
                getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                    (rel === "enemy" ? enemyUnits : ownUnits).filter((u) => pred(u.rules)).map((u) => u.id),
                mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true, isVisibleTile: () => true },
            };
            squad.onAiUpdate(
                {
                    game: g,
                    actionBatcher: batcher,
                    difficulty: "brutal",
                    player: { name: "bot" },
                    matchAwareness: { getHostilesNearPoint: () => enemyUnits.map((u) => ({ unitId: u.id })) },
                } as any,
                {
                    getUnitIds: () => ownUnits.map((u) => u.id),
                    getUnitsMatchingByRule: () => ownUnits.map((u) => u.id),
                    getCenterOfMass: () => new Vector2(20, 21),
                    getMaxDistanceToCenterOfMass: () => 1,
                    getUniqueName: () => "fieldArmy",
                } as any,
                () => {},
            );
            batcher.resolve({ orderUnits: (...args: any[]) => cmds.push(args) } as any, g.mapApi);
            return { cmds, squad };
        };

        const r1 = runSquadStep([reload1, reload2, loadedHighId], [woundedEnemy, healthyEnemy], undefined, 6000);
        expect(r1.cmds.some((c) => c[0].includes(105) && c[1] === OrderType.Attack && c[2] === 201)).toBe(true);

        // 2. Firing-burst tank (previous Attack on wounded 90hp enemy) still credits committedDamage so a loaded teammate rolls fire
        const burstLeader = makeRhino(301, "bot", 20, 20, 400, 0, AttackState.Idle, 100);
        const targetA = makeRhino(401, "enemy", 24, 20, 90, 0);
        const targetB = makeRhino(402, "enemy", 24, 21, 400, 0);
        const burstRun1 = runSquadStep([burstLeader], [targetA, targetB], undefined, 6100);
        expect(burstRun1.cmds).toEqual([[[301], OrderType.Attack, 401]]);

        burstLeader.attackState = AttackState.Firing;
        burstLeader.isFiring = true;
        const loadedTeammate = makeRhino(302, "bot", 20, 21, 400, 0, AttackState.Idle, 100);
        const burstRun2 = runSquadStep([burstLeader, loadedTeammate], [targetA, targetB], burstRun1.squad, 6106);
        expect(burstRun2.cmds.some((c) => c[0].includes(302) && c[1] === OrderType.Attack && c[2] === 402)).toBe(true);

        // 3. Reloading core tank (cooldown=45) holds its living in-range previous Attack target, and retargets when it dies
        const holdShooter = makeRhino(501, "bot", 20, 20, 400, 0);
        const firstEnemy = makeRhino(601, "enemy", 24, 20, 310, 0);
        const lowerHpLater = makeRhino(602, "enemy", 24, 21, 130, 0);
        const holdStep1 = runSquadStep([holdShooter], [firstEnemy], undefined, 6200);
        expect(holdStep1.cmds).toEqual([[[501], OrderType.Attack, 601]]);

        holdShooter.primaryWeapon.cooldownTicks = 45;
        holdShooter.isIdle = false;
        const holdStep2 = runSquadStep([holdShooter], [firstEnemy, lowerHpLater], holdStep1.squad, 6206);
        expect(holdStep2.cmds.some((c) => c[2] === 602)).toBe(false);

        const holdStep3 = runSquadStep([holdShooter], [lowerHpLater], holdStep1.squad, 6212);
        expect(holdStep3.cmds).toEqual([[[501], OrderType.Attack, 602]]);

        // 4. Reloading MTNKs preserve a 1-damage focusLock seed on HTNK across reload cycles without accumulating -340 overkill
        const makeGrizzly = (id: number, rx: number, ry: number, cd = 0) => {
            const base = makeRhino(id, "bot", rx, ry, 300, cd, AttackState.Idle, 65);
            return {
                ...base,
                name: "MTNK",
                maxHitPoints: 300,
                rules: { ...base.rules, name: "MTNK", primary: "105mm" },
            };
        };
        const focusRhino = makeRhino(701, "enemy", 24, 21, 335, 0);
        const closerRhino = makeRhino(702, "enemy", 24, 20, 400, 0);

        const reloadSeeders = [1, 2, 3, 4, 5].map((idx) => makeGrizzly(710 + idx, 20, 21, 0));
        const seedStep = runSquadStep(reloadSeeders, [focusRhino], undefined, 6300);
        expect(seedStep.cmds.some((c) => c[2] === 701)).toBe(true);

        for (const seeder of reloadSeeders) {
            seeder.primaryWeapon.cooldownTicks = 45;
            seeder.isIdle = false;
        }
        const loadedGrizzly1 = makeGrizzly(720, 20, 20, 0);
        const oneSeederStep = runSquadStep(
            [reloadSeeders[0], loadedGrizzly1],
            [focusRhino, closerRhino],
            seedStep.squad,
            6306,
        );
        expect(oneSeederStep.cmds.some((c) => c[0].includes(720) && c[2] === 701)).toBe(true);
        expect(oneSeederStep.cmds.some((c) => c[0].includes(720) && c[2] === 702)).toBe(false);

        const loadedGrizzly5 = makeGrizzly(721, 20, 20, 0);
        const fiveSeedersStep = runSquadStep(
            [...reloadSeeders, loadedGrizzly5],
            [focusRhino, closerRhino],
            seedStep.squad,
            6312,
        );
        expect(fiveSeedersStep.cmds.some((c) => c[0].includes(721) && c[2] === 701)).toBe(true);
        expect(fiveSeedersStep.cmds.some((c) => c[0].includes(721) && c[2] === 702)).toBe(false);
    });
});
