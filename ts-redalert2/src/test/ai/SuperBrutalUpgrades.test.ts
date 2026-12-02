import { describe, expect, mock, test } from "bun:test";
import { BuildStatus } from "../../game/gameobject/Building";
import {
    AttackState,
    LandType,
    MovementZone,
    ObjectType,
    OrderType,
    QueueStatus,
    QueueType,
    SpeedType,
    SuperWeaponStatus,
    SuperWeaponType,
    Vector2,
    ZoneType,
} from "../../game/ai/thirdpartbot/builtIn/game-api";
import { getBrutalRefineryPlacement, getBrutalStretchPlacement, scoreResourcePatchUtility } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/baseStretchPlacement";
import { distributeBrutalMiners } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/minerDistribution";
import { isArmedEnemyStructure, predictIncomingThreatsToPoint, updateEnemyIntel } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/enemyIntel";
import { sampleBattlefieldAt } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/battlefieldField";
import {
    evaluateDefenseMatrixPriority,
    evaluateMcvRelocationPlan,
    getRequiredMatrixPowerBuffer,
    selectAntiHeistBunkerSlamTile,
    selectOptimalDefenseMatrixTile,
    selectTerrainAdvantageStagingPoint,
} from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/utilityEngine";
import { runAssetMicroDirector } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/assetMicroDirector";
import { hasActiveParasiteEmergency, isVehicleParasiteInfested, updateParasiteWatch } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/parasiteCure";
import { applyOperatingCashBandToRequests, computeVisibleSafeResourcePool, getBrutalMidLateRadarPriority, getBrutalThirdRefineryBoost, getLateWarFloatingFactoryPriority, shouldCapMidGameDogs } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/brutalEconomyBoost";
import { evacuateLiveDamagedMiners } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/minerEscortMission";
import { EngineerMissionFactory } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/engineerMission";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { evaluateTerrorDroneProductionPriority } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/terrorDroneMission";
import { McvRelocateMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/mcvRelocateMission";
import {
    canCleanupCrippledEnemy,
    chooseBrutalStrategicObjective,
    getMemoryAdjustedEnemyCounts,
    isPassableGroundSearchTile,
    shouldAllowBrutalSupportRequest,
    shouldHoldTrickleAssault,
    shouldKeepBrutalAirAssaultWhenDecimated,
} from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/brutalAssaultBrain";
import { SuperWeaponSupport } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/superWeaponSupport";
import { AirStrikeMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/airStrikeMission";
import { VehicleRepairMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/vehicleRepairMission";
import {
    getAlliedGiSupportRequest,
    getBrutalMidLateRadarPriority,
    getBrutalThirdRefineryBoost,
    getTechHeavyVehicleRequest,
} from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/brutalEconomyBoost";
import { chooseTacticalTarget } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/tacticalTargeting";
import { raidTargetIsSafe } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/strategicTargets";
import { ArmoredHeistMission, ArmoredHeistMissionFactory, defendOwnConYardAgainstHeist, isHoldingHeistBunker, markHoldingHeistBunker, planArmoredHeist, selectForwardBunkerDropTile } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/armoredHeistMission";
import { findHarvesterRaidThreat, MinerEscortMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/minerEscortMission";
import { MultiProngMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/multiProngMission";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { BRUTAL_PARAMS } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/brutalParams";
import { getDisguisedMiragesNear, updateMirageDetector } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/mirageDetector";
import { evaluateOpponentDoctrine } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/opponentDoctrine";
import { isDecisiveAllOutWindow } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/multiFrontCoordinator";
import { evaluateEngagementConfidence, planAttackCorridor, planRetreatCorridor } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/tacticalPlanner";
import { computeSpiderBlindArcCutInPoint } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/terrorDroneMission";
import { getInfantryCrushPoint } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/infantryCrushing";

describe("Super-Brutal AI upgrades", () => {
    test("base-walk stretches toward safe gem patches and blocks factory exit obstructions", () => {
        const conyard = {
            id: 1,
            name: "GACNST",
            tile: { rx: 10, ry: 10, z: 0 },
            foundation: { width: 3, height: 3 },
            rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true, baseNormal: true },
        };
        const factory = {
            id: 2,
            name: "GAWEAP",
            tile: { rx: 10, ry: 15, z: 0 },
            foundation: { width: 4, height: 3 },
            rules: { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true, baseNormal: true },
        };
        const resources = [
            { tile: { rx: 4, ry: 10, z: 0 }, ore: 15, gems: 0 },
            { tile: { rx: 24, ry: 10, z: 0 }, ore: 0, gems: 20 },
        ];
        const game: any = {
            getCurrentTick: () => 120,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : [conyard, factory].filter((u) => pred(u.rules)).map((u) => u.id),
            getGameObjectData: (id: number) => [conyard, factory].find((u) => u.id === id),
            getUnitData: (id: number) => [conyard, factory].find((u) => u.id === id),
            getBuildingPlacementData: () => ({ foundation: { width: 2, height: 2 } }),
            canPlaceBuilding: () => true,
            mapApi: {
                getAllTilesResourceData: () => resources,
                isVisibleTile: () => true,
                getTileResourceData: () => ({ ore: 0, gems: 0 }),
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0, id: `${rx},${ry}` }),
                isPassableTile: () => true,
                hasBridgeOnTile: () => false,
                getTilesInRect: (rect: any) => {
                    const out = [];
                    for (let x = rect.x; x < rect.x + rect.width; x++) {
                        for (let y = rect.y; y < rect.y + rect.height; y++) {
                            out.push({ rx: x, ry: y, z: 0, id: `${x},${y}` });
                        }
                    }
                    return out;
                },
            },
        };
        const player: any = { name: "bot", startLocation: new Vector2(10, 10) };
        const powerSite = getBrutalStretchPlacement(game, player, { name: "GAPOWR", type: ObjectType.Building, adjacent: 4 } as any);
        expect(powerSite).toBeDefined();
        // Stretches toward +x where the gem patch at (24, 10) sits rather than -x normal ore at (4, 10)
        expect(powerSite!.rx).toBeGreaterThan(10);
        // Never blocks factory exit at rx=14..16, ry=15..17
        const blockedCheck = getBrutalRefineryPlacement(game, player, { name: "GAREFN", type: ObjectType.Building, adjacent: 6 } as any);
        expect(blockedCheck).toBeDefined();
        expect(blockedCheck!.rx).toBeGreaterThan(12);
    });

    test("real-engine miner actively digging normal ore switches to safe visible gems, while heavily loaded miner finishes trip", () => {
        const actions = { orderUnits: mock(() => {}) };
        const resources = [
            { tile: { rx: 2, ry: 0, z: 0 }, ore: 15, gems: 0 },
            { tile: { rx: 12, ry: 0, z: 0 }, ore: 0, gems: 20 },
        ];
        const makeMiner = (id: number, harvestedOre: number) =>
            ({
                id,
                name: "HARV",
                owner: "bot",
                type: ObjectType.Vehicle,
                tile: { rx: 2, ry: 0, z: 0 },
                hitPoints: 1000,
                maxHitPoints: 1000,
                isIdle: false,
                harvestedOre,
                harvestedGems: 0,
                onBridge: false,
                rules: { name: "HARV", harvester: true, speedType: SpeedType.Track },
            }) as any;

        const lightMiner = makeMiner(1, 2);
        const heavyMiner = makeMiner(2, 14);
        const refinery: any = { id: 10, owner: "bot", tile: { rx: -10, ry: 0, z: 0 }, rules: { refinery: true } };
        const game: any = {
            getCurrentTick: () => 300,
            getPlayerData: () => ({ name: "bot", startLocation: new Vector2(0, 0) }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : [lightMiner, heavyMiner, refinery].filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [lightMiner, heavyMiner, refinery].find((u) => u.id === id),
            getGameObjectData: (id: number) => [lightMiner, heavyMiner, refinery].find((u) => u.id === id),
            mapApi: {
                getAllTilesResourceData: () => resources,
                isVisibleTile: () => true,
                getTileResourceData: (t: any) => resources.find((r) => r.tile.rx === t.rx && r.tile.ry === t.ry) ?? { ore: 0, gems: 0 },
                findPath: (_s: any, start: any, end: any) => [end, start],
            },
        };
        distributeBrutalMiners(game, "bot", actions, [lightMiner, heavyMiner], [], new Map());
        expect(actions.orderUnits).toHaveBeenCalledTimes(1);
        expect(actions.orderUnits).toHaveBeenCalledWith([1], OrderType.Gather, 12, 0);
    });

    test("persistent enemy intel retains shrouded forces and purges destroyed structures once tile is visible", () => {
        let tick = 100;
        const shroudedTiles = new Set<string>();
        const enemies: any[] = [
            {
                id: 50,
                name: "ATESLA",
                owner: "enemy",
                type: ObjectType.Building,
                tile: { rx: 40, ry: 40 },
                rules: { name: "ATESLA", type: ObjectType.Building, primary: "PrismShot" },
            },
            {
                id: 51,
                name: "HTNK",
                owner: "enemy",
                type: ObjectType.Vehicle,
                zone: ZoneType.Ground,
                tile: { rx: 42, ry: 40 },
                rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
            },
        ];
        const game: any = {
            getCurrentTick: () => tick,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (name: string) => ({ name, isCombatant: true }),
            getVisibleUnits: () => enemies.filter((e) => !shroudedTiles.has(`${e.tile.rx},${e.tile.ry}`)).map((e) => e.id),
            getUnitData: (id: number) => enemies.find((e) => e.id === id),
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry }),
                isVisibleTile: (tile: any) => !shroudedTiles.has(`${tile.rx},${tile.ry}`),
            },
        };

        updateEnemyIntel(game, "bot");
        // Enemy gets covered by Gap Generator shroud
        shroudedTiles.add("40,40");
        shroudedTiles.add("42,40");
        tick = 160;
        const counts = getMemoryAdjustedEnemyCounts(game, "bot", 0, 0, 0);
        expect(counts.defences).toBe(1);
        expect(counts.vehicles).toBe(1);

        // Once tile (40,40) is visible again and building 50 is destroyed, memory purges it immediately
        enemies.splice(0, 1);
        shroudedTiles.delete("40,40");
        tick = 200;
        const afterDestroy = getMemoryAdjustedEnemyCounts(game, "bot", 0, 0, 0);
        expect(afterDestroy.defences).toBe(0);
    });

    test("power-cut targeting prioritizes unguarded enemy power plants when enemy relies on Prism/Tesla/Grand Cannon", () => {
        const prismTower: any = {
            id: 1,
            name: "ATESLA",
            owner: "enemy",
            type: ObjectType.Building,
            tile: { rx: 30, ry: 30 },
            rules: { name: "ATESLA", type: ObjectType.Building, primary: "PrismShot" },
            primaryWeapon: { maxRange: 8, projectileRules: { isAntiGround: true } },
        };
        const guardedFactory: any = {
            id: 2,
            name: "GAWEAP",
            owner: "enemy",
            type: ObjectType.Building,
            tile: { rx: 33, ry: 30 },
            rules: { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true },
        };
        const exposedPower: any = {
            id: 3,
            name: "GAPOWR",
            owner: "enemy",
            type: ObjectType.Building,
            tile: { rx: 16, ry: 30 },
            rules: { name: "GAPOWR", type: ObjectType.Building, power: 150 },
        };
        const garrisonHouse: any = {
            id: 4,
            name: "CAHSE01",
            owner: "enemy",
            type: ObjectType.Building,
            tile: { rx: 50, ry: 50 },
            rules: { name: "CAHSE01", type: ObjectType.Building, canBeOccupied: true },
        };
        expect(isArmedEnemyStructure(garrisonHouse)).toBe(true);

        const game: any = {
            getCurrentTick: () => 5000,
            getVisibleUnits: () => [1, 2, 3],
            getUnitData: (id: number) => [prismTower, guardedFactory, exposedPower].find((u) => u.id === id),
            mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true },
        };
        const chosen = chooseBrutalStrategicObjective(
            game,
            "bot",
            new Vector2(10, 30),
            [prismTower, guardedFactory, exposedPower],
            false,
            1.1,
        );
        expect(chosen?.targetId).toBe(exposedPower.id);
    });

    test("vanguard march cohesion never halts front-line tanks for newly spawned reinforcements far at home", () => {
        const prev = BRUTAL_PARAMS.assault.marchCohesion;
        BRUTAL_PARAMS.assault.marchCohesion = 1;
        try {
            const target = new Vector2(100, 0);
            // 3 vanguard tanks near x=78..80 (distance 20..22), plus 4 fresh reinforcements back at x=5..10 (distance 90..95)
            const xs = [80, 79, 78, 10, 8, 6, 5];
            const units: any[] = xs.map((x, i) => ({
                id: i + 1,
                name: "HTNK",
                owner: "bot",
                type: ObjectType.Vehicle,
                zone: ZoneType.Ground,
                tile: { rx: x, ry: 0, z: 0 },
                hitPoints: 400,
                maxHitPoints: 400,
                canMove: true,
                isIdle: false,
                isFiring: false,
                attackState: AttackState.Idle,
                rules: { name: "HTNK", isSelectableCombatant: true, speedType: SpeedType.Track, movementZone: MovementZone.Normal },
                primaryWeapon: {
                    maxRange: 6,
                    minRange: 0,
                    cooldownTicks: 0,
                    rules: { damage: 90, rof: 60, burst: 1 },
                    projectileRules: { isAntiGround: true },
                    warheadRules: { verses: new Map([[0, 1]]) },
                },
            }));
            const orders: any[][] = [];
            const game: any = {
                getCurrentTick: () => 600,
                getPlayerData: () => ({ startLocation: new Vector2() }),
                getUnitData: (id: number) => units.find((u) => u.id === id),
                getVisibleUnits: (_p: string, rel: string, f = (_r: any) => true) =>
                    rel === "enemy" ? [] : units.filter((u) => f(u.rules)).map((u) => u.id),
                mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }), isPassableTile: () => true },
            };
            const mission: any = {
                getUnitIds: () => units.map((u) => u.id),
                getUnitsMatchingByRule: (_g: any, pred: any) => units.filter((u) => pred(u.rules)).map((u) => u.id),
                getCenterOfMass: () => new Vector2(40, 0),
                getMaxDistanceToCenterOfMass: () => 40,
                getUniqueName: () => "vanguard-test",
            };
            const squad = new CombatSquad(new Vector2(), target, 15);
            const batcher = new ActionBatcher();
            squad.onAiUpdate(
                { game, actionBatcher: batcher, difficulty: "brutal", player: { name: "bot" }, matchAwareness: { getHostilesNearPoint: () => [] } } as any,
                mission,
                () => {},
            );
            batcher.resolve({ orderUnits: (...args: any[]) => orders.push(args) } as any, game.mapApi);
            const stopped = orders.filter((o) => o[1] === OrderType.Stop).flatMap((o) => o[0]);
            expect(stopped).toEqual([]);
        } finally {
            BRUTAL_PARAMS.assault.marchCohesion = prev;
        }
    });

    test("SuperWeaponSupport fires Nuke, Iron Curtain (avoiding friendly infantry), and Chronosphere water-sink", () => {
        const activations: any[][] = [];
        const ownTanks: any[] = [1, 2, 3].map((id) => ({
            id,
            name: "HTNK",
            owner: "bot",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            tile: { rx: 20, ry: 19 + id },
            hitPoints: 400,
            maxHitPoints: 400,
            isWarpedOut: false,
            primaryWeapon: { maxRange: 6 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, cost: 900, organic: false },
        }));
        const ownInfantry: any = {
            id: 9,
            name: "E2",
            owner: "bot",
            type: ObjectType.Infantry,
            zone: ZoneType.Ground,
            tile: { rx: 20, ry: 20 },
            hitPoints: 100,
            maxHitPoints: 100,
            rules: { name: "E2", type: ObjectType.Infantry, organic: true },
        };
        const enemyFactory: any = {
            id: 50,
            name: "GAWEAP",
            owner: "enemy",
            type: ObjectType.Building,
            tile: { rx: 60, ry: 60 },
            foundation: { width: 4, height: 3 },
            rules: { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true, cost: 2000 },
        };
        const enemyTanks: any[] = [60, 61].map((id, i) => ({
            id,
            name: "MTNK",
            owner: "enemy",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            onBridge: false,
            tile: { rx: 24, ry: 20 + i },
            rules: { name: "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, cost: 700 },
        }));

        let readySw = SuperWeaponType.MultiMissile;
        let includeOwnInfantry = true;
        let tick = 100;

        const game: any = {
            getCurrentTick: () => tick,
            getAllSuperWeaponData: () => [{ playerName: "bot", type: readySw, status: SuperWeaponStatus.Ready, timerSeconds: 0 }],
            getVisibleUnits: (_n: string, rel: string) => {
                if (rel === "enemy") return [enemyFactory, ...enemyTanks].map((u) => u.id);
                return (includeOwnInfantry ? [...ownTanks, ownInfantry] : ownTanks).map((u) => u.id);
            },
            getUnitData: (id: number) => [...ownTanks, ownInfantry, enemyFactory, ...enemyTanks].find((u) => u.id === id),
            mapApi: {
                getRealMapSize: () => ({ width: 80, height: 80 }),
                isVisibleTile: () => true,
                hasBridgeOnTile: () => false,
                isPassableTile: (tile: any) => tile.landType !== LandType.Water,
                getTile: (rx: number, ry: number) => ({
                    rx,
                    ry,
                    landType: rx >= 40 && rx <= 46 && ry >= 40 && ry <= 46 ? LandType.Water : LandType.Clear,
                }),
            },
        };
        const context: any = {
            difficulty: "brutal",
            game,
            player: { name: "bot", actions: { activateSuperWeapon: (...args: any[]) => activations.push(args) } },
        };
        const sw = new SuperWeaponSupport();

        // 1. Nuke strikes enemy factory and avoids friendly units
        sw.onAiUpdate(context);
        expect(activations).toHaveLength(1);
        expect(activations[0][0]).toBe(SuperWeaponType.MultiMissile);
        expect(activations[0][1].rx).toBeGreaterThanOrEqual(60);

        // 2. Iron Curtain refuses 3x3 box containing friendly infantry, then fires once infantry moves out
        activations.length = 0;
        readySw = SuperWeaponType.IronCurtain;
        tick = 160;
        sw.onAiUpdate(context);
        expect(activations).toHaveLength(0);

        includeOwnInfantry = false;
        tick = 200;
        sw.onAiUpdate(context);
        expect(activations).toHaveLength(1);
        expect(activations[0][0]).toBe(SuperWeaponType.IronCurtain);

        // 3. Chronosphere teleports clustered enemy tanks straight into water
        activations.length = 0;
        readySw = SuperWeaponType.ChronoSphere;
        tick = 260;
        sw.onAiUpdate(context);
        expect(activations).toHaveLength(1);
        expect(activations[0][0]).toBe(SuperWeaponType.ChronoSphere);
        expect(activations[0][2].landType).toBe(LandType.Water);
    });

    test("anti-trickle guard, tech heavy vehicle escalation (Prism/Apoc), and Allied air strike rearm work cleanly", () => {
        const fourGrizzlies: any[] = [1, 2, 3, 4].map((id) => ({ id, name: "MTNK" }));
        const sixGrizzlies: any[] = [1, 2, 3, 4, 5, 6].map((id) => ({ id, name: "MTNK" }));
        const fourRhinos: any[] = [10, 11, 12, 13].map((id) => ({ id, name: "HTNK" }));
        expect(shouldHoldTrickleAssault(5000, 2, fourGrizzlies, fourRhinos, 12, 0, false)).toBe(true);
        expect(shouldHoldTrickleAssault(5000, 2, sixGrizzlies, [], 12, 0, false)).toBe(false);
        expect(shouldHoldTrickleAssault(5000, 2, fourGrizzlies, fourRhinos, 12, 0, true)).toBe(false);
        expect(shouldHoldTrickleAssault(5000, 2, fourGrizzlies, [], 0, 0, false)).toBe(true);
        expect(shouldHoldTrickleAssault(900, 0, fourGrizzlies, [], 0, 0, false)).toBe(false);
        // 5 Grizzlies hold against 4 Rhinos without air/siege, but attack once 2+ air units support them
        expect(shouldHoldTrickleAssault(9500, 3, [...fourGrizzlies, { id: 5, name: "MTNK" } as any], fourRhinos, 0, 0, false)).toBe(true);
        expect(shouldHoldTrickleAssault(9500, 3, [...fourGrizzlies, { id: 5, name: "MTNK" } as any], fourRhinos, 0, 2, false)).toBe(false);

        const orders: any[][] = [];
        const pad: any = {
            id: 90,
            name: "GAAIRC",
            owner: "bot",
            type: ObjectType.Building,
            tile: { rx: 5, ry: 5 },
            rules: { name: "GAAIRC", type: ObjectType.Building },
        };
        const emptyJet: any = {
            id: 2,
            name: "BEAG",
            owner: "bot",
            type: ObjectType.Aircraft,
            zone: ZoneType.Air,
            ammo: 0,
            hitPoints: 200,
            maxHitPoints: 200,
            isIdle: true,
            isWarpedOut: false,
            tile: { rx: 30, ry: 30 },
            rules: { name: "BEAG", type: ObjectType.Aircraft },
        };
        const econUnits: any[] = [
            ...[10, 11, 12].map((id) => ({ id, name: "CMIN", owner: "bot", rules: { name: "CMIN", harvester: true } })),
            ...[20, 21, 22, 23, 24].map((id) => ({ id, name: "MTNK", owner: "bot", rules: { name: "MTNK" } })),
        ];

        const airWing = new AirStrikeMission(() => {});
        airWing.addUnit(emptyJet.id);

        const game: any = {
            getCurrentTick: () => 500,
            getPlayerData: (n: string) => ({ name: n, credits: 1000, country: { name: "Americans" }, startLocation: new Vector2(10, 10), isCombatant: n === "bot" }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") return [];
                return [pad, emptyJet, ...econUnits].filter((u) => pred(u.rules)).map((u) => u.id);
            },
            getUnitData: (id: number) => [pad, emptyJet, ...econUnits].find((u) => u.id === id),
            getGameObjectData: (id: number) => [pad, emptyJet, ...econUnits].find((u) => u.id === id),
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry }),
                isPassableTile: () => true,
            },
        };
        expect(
            getTechHeavyVehicleRequest(game, game.getPlayerData("bot"), [{ name: "SREF" } as any, { name: "MTNK" } as any]),
        ).toEqual({ name: "SREF", priority: 78 });

        const batcher = new ActionBatcher();
        const ctx: any = {
            difficulty: "brutal",
            game,
            actionBatcher: batcher,
            matchAwareness: { getMainRallyPoint: () => new Vector2(14, 10) },
            player: {
                name: "bot",
                production: { getAvailableObjects: () => [], getQueueData: () => ({ status: QueueStatus.Idle, items: [] }) },
            },
        };
        airWing.onAiUpdate(ctx);
        batcher.resolve({ orderUnits: (...args: any[]) => orders.push(args) } as any);

        expect(orders).toContainEqual([[2], OrderType.Dock, 90]);
    });

    test("V1: single-air-unit regroup, depleted-ore migration, and late-war crippled-enemy cleanup", () => {
        // 1 Rocketeer facing 4 enemy tanks must NOT block decimated ground regroup, while 2+ Rocketeers continue pressing
        expect(shouldKeepBrutalAirAssaultWhenDecimated(1, 0, 4)).toBe(false);
        expect(shouldKeepBrutalAirAssaultWhenDecimated(0, 1, 4)).toBe(false);
        expect(shouldKeepBrutalAirAssaultWhenDecimated(2, 0, 4)).toBe(true);

        // Late-game cleanup finishes a 0-armor, 0-defense crippled opponent with 2 surviving tanks, but never early or into towers
        const loneFactory: any = { id: 77, type: ObjectType.Building, rules: { type: ObjectType.Building } };
        expect(canCleanupCrippledEnemy(15000, 2, 0, 0, 0, [loneFactory])).toBe(true);
        expect(canCleanupCrippledEnemy(8000, 2, 0, 0, 0, [loneFactory])).toBe(false);
        expect(canCleanupCrippledEnemy(15000, 2, 0, 1, 0, [loneFactory])).toBe(false);

        // Depleted-ore migration guides an idle empty miner at tick >= 6000 to a distant unserved ore patch
        const actions = { orderUnits: mock(() => {}) };
        const distantOre = [{ tile: { rx: 38, ry: 0, z: 0 }, ore: 25, gems: 0 }];
        const idleMiner: any = {
            id: 5,
            name: "HARV",
            owner: "bot",
            type: ObjectType.Vehicle,
            tile: { rx: 6, ry: 0, z: 0 },
            hitPoints: 1000,
            maxHitPoints: 1000,
            isIdle: true,
            harvestedOre: 0,
            harvestedGems: 0,
            onBridge: false,
            rules: { name: "HARV", harvester: true, speedType: SpeedType.Track },
        };
        const ref: any = { id: 10, owner: "bot", tile: { rx: 0, ry: 0, z: 0 }, rules: { refinery: true } };
        const game: any = {
            getCurrentTick: () => 8000,
            getPlayerData: () => ({ name: "bot", startLocation: new Vector2(0, 0) }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : [idleMiner, ref].filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [idleMiner, ref].find((u) => u.id === id),
            getGameObjectData: (id: number) => [idleMiner, ref].find((u) => u.id === id),
            mapApi: {
                getAllTilesResourceData: () => distantOre,
                isVisibleTile: () => true,
                getTileResourceData: () => ({ ore: 0, gems: 0 }),
                findPath: (_s: any, start: any, end: any) => [end, start],
            },
        };
        distributeBrutalMiners(game, "bot", actions, [idleMiner], [], new Map());
        expect(actions.orderUnits).toHaveBeenCalledWith([5], OrderType.Gather, 38, 0);
    });

    test("V2: home-only VehicleRepairMission heals nearby wounded veterans without yanking distant frontline tanks, and shroud search rejects water", () => {
        const depot: any = {
            id: 100,
            name: "NADEPT",
            owner: "bot",
            type: ObjectType.Building,
            hitPoints: 800,
            maxHitPoints: 800,
            tile: { rx: 10, ry: 10 },
            rules: { name: "NADEPT", type: ObjectType.Building },
        };
        const mkTank = (id: number, hp: number, rx: number, vet = 0): any => ({
            id,
            name: "HTNK",
            owner: "bot",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            hitPoints: hp,
            maxHitPoints: 400,
            veteranLevel: vet,
            canMove: true,
            isIdle: true,
            isFiring: false,
            isWarpedOut: false,
            tile: { rx, ry: 10 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
        });
        const healthyTanks = [mkTank(1, 400, 30), mkTank(2, 400, 31), mkTank(3, 400, 32), mkTank(4, 400, 33)];
        const homeWoundedVet = mkTank(5, 140, 16, 1); // within 6 tiles of depot (< 18)
        const distantFrontlineWounded = mkTank(6, 100, 45, 2); // 35 tiles away (> 18) -> never yanked!
        const allUnits = [depot, ...healthyTanks, homeWoundedVet, distantFrontlineWounded];

        const game: any = {
            getCurrentTick: () => 9500,
            getPlayerData: () => ({ name: "bot", credits: 800, power: { isLowPower: false } }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : allUnits.filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => allUnits.find((u) => u.id === id),
        };
        const repairMission = new VehicleRepairMission(() => {});
        const batcher = new ActionBatcher();
        const claimAction = repairMission._onAiUpdate({
            difficulty: "brutal",
            game,
            actionBatcher: batcher,
            player: { name: "bot" },
        } as any);
        // Claims ONLY home wounded tank #5, never distant frontline tank #6
        expect(claimAction).toEqual({ type: "requestSpecific", unitIds: [5], priority: 82 });

        // Once tank #5 is healed to >= 92% HP, it is released back to the field army
        repairMission.addUnit(5);
        homeWoundedVet.hitPoints = 385;
        const releaseAction = repairMission._onAiUpdate({
            difficulty: "brutal",
            game,
            actionBatcher: batcher,
            player: { name: "bot" },
        } as any);
        expect(releaseAction).toEqual({ type: "releaseUnits", unitIds: [5] });

        // Passable shroud search rejects water/cliff tiles
        const waterGame: any = {
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry }),
                isPassableTile: (t: any) => t.rx < 50,
                findPath: (_s: any, start: any, end: any) => (end.tile.rx < 50 ? [end, start] : []),
            },
        };
        expect(isPassableGroundSearchTile(waterGame, { rx: 60, ry: 10 }, new Vector2(10, 10))).toBe(false);
        expect(isPassableGroundSearchTile(waterGame, { rx: 20, ry: 10 }, new Vector2(10, 10))).toBe(true);
    });

    test("V3: Soviet Pure-Rhino discipline blocks V3/APOC traps, national superpowers unlock cleanly, veteran tanks get focus-fired, and Oil Derricks are raidable", () => {
        const sovietUnits: any[] = [
            ...[1, 2, 3].map((id) => ({ id, name: "HARV", rules: { name: "HARV", harvester: true } })),
            ...[10, 11, 12, 13, 14, 15].map((id) => ({ id, name: "HTNK", rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } })),
        ];
        const sovietGame: any = {
            getCurrentTick: () => 9500,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({ name: n, credits: 1400, country: { name: "Russians" }, isCombatant: true }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : sovietUnits.filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => sovietUnits.find((u) => u.id === id),
            mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true },
        };
        // Below $3500 + 14 Rhinos, Soviet refuses slow V3 / APOC traps so 100% of funds pump fast Rhinos
        expect(
            getTechHeavyVehicleRequest(sovietGame, sovietGame.getPlayerData("bot"), [{ name: "APOC" } as any, { name: "V3" } as any]),
        ).toBeUndefined();
        expect(shouldAllowBrutalSupportRequest("APOC", 2, 8, 3, 1400)).toBe(false);
        expect(shouldAllowBrutalSupportRequest("V3", 2, 8, 3, 1400)).toBe(false);
        expect(shouldAllowBrutalSupportRequest("APOC", 2, 15, 4, 3800)).toBe(true);

        // Duplicate Repair Depot is strictly blocked (count >= 1 -> 0), and 3rd Refinery boosts in protracted war
        expect(getBrutalMidLateRadarPriority(sovietGame, sovietGame.getPlayerData("bot"), "NADEPT", 1, 2, 2, 3, 6, 3000, false)).toBe(0);
        expect(getBrutalThirdRefineryBoost(sovietGame, 2, 2, 4, 6, 1500, false)).toBe(48);
        expect(getBrutalThirdRefineryBoost({ getCurrentTick: () => 5000 } as any, 2, 2, 4, 6, 1500, false)).toBeUndefined();

        // Korea (`Alliance`) unlocks Airforce Command (`GAAIRC`) once 2 refineries + 3 tanks exist
        const koreaPlayer: any = { name: "bot", country: { name: "Alliance" }, power: { isLowPower: false } };
        expect(getBrutalMidLateRadarPriority(sovietGame, koreaPlayer, "GAAIRC", 0, 2, 1, 2, 3, 700, false)).toBe(42);

        // Veteran tank focus-fire prefers an equally positioned Elite/Veteran tank over a Rookie tank
        const mkCombatTank = (id: number, vet: number): any => ({
            id,
            name: "HTNK",
            owner: id === 1 ? "bot" : "enemy",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            veteranLevel: vet,
            hitPoints: 400,
            maxHitPoints: 400,
            tile: { rx: id === 1 ? 0 : 5, ry: 0 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, armor: 0, primary: "120mm", isSelectableCombatant: true },
            primaryWeapon: {
                maxRange: 5.75,
                minRange: 0,
                cooldownTicks: 0,
                rules: { damage: 90, rof: 60, burst: 1 },
                projectileRules: { isAntiGround: true },
                warheadRules: { verses: new Map([[0, 1]]) },
            },
        });
        const attacker = mkCombatTank(1, 0);
        const rookieEnemy = mkCombatTank(2, 0);
        const eliteEnemy = mkCombatTank(3, 2);
        expect(chooseTacticalTarget(attacker, [rookieEnemy, eliteEnemy], new Map())?.id).toBe(eliteEnemy.id);

        // Allied GI combined-arms support activates after War Factory + 2 Refineries + >= 3 core tanks
        const alliedOwned: any[] = [
            { name: "GAWEAP", rules: { name: "GAWEAP", weaponsFactory: true } },
            { name: "GAREFN", rules: { name: "GAREFN", refinery: true } },
            { name: "GAREFN", rules: { name: "GAREFN", refinery: true } },
            { name: "CMIN", rules: { name: "CMIN", harvester: true } },
            { name: "CMIN", rules: { name: "CMIN", harvester: true } },
            { name: "MTNK", rules: { name: "MTNK" } },
            { name: "MTNK", rules: { name: "MTNK" } },
            { name: "MTNK", rules: { name: "MTNK" } },
        ];
        const enemyTank: any = { id: 99, name: "HTNK", owner: "enemy", type: ObjectType.Vehicle, tile: { rx: 40, ry: 40 }, rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } };
        const alliedGame: any = {
            getCurrentTick: () => 6000,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({ name: n, credits: 800, country: { name: "Americans" }, isCombatant: true }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? (pred(enemyTank.rules) ? [99] : []) : alliedOwned.filter((u) => pred(u.rules)).map((_, i) => i + 1),
            getUnitData: () => enemyTank,
            mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true },
        };
        expect(getAlliedGiSupportRequest(alliedGame, alliedGame.getPlayerData("bot"), [{ name: "E1" } as any])).toEqual({
            name: "E1",
            priority: 62,
        });

        // Unprotected enemy Tech Oil Derrick (`CAOILD`, produceCashAmount > 0) is a valid raid target
        const oilDerrick: any = {
            id: 88,
            name: "CAOILD",
            owner: "enemy",
            type: ObjectType.Building,
            hitPoints: 500,
            maxHitPoints: 500,
            tile: { rx: 30, ry: 30 },
            rules: { name: "CAOILD", type: ObjectType.Building, armor: 0, produceCashAmount: 20 },
        };
        expect(raidTargetIsSafe(oilDerrick, [attacker], [oilDerrick])).toBe(true);
    });

    test("V4 Special Topic (Armored Heist): computes map-edge flank route, vetoes Tesla-ringed targets, preserves passenger limbo ID, and sells captured ConYard under fire", () => {
        const enemyConYard: any = {
            id: 500,
            name: "NACNST",
            owner: "enemy",
            type: ObjectType.Building,
            hitPoints: 1000,
            maxHitPoints: 1000,
            tile: { rx: 70, ry: 50 },
            foundation: { width: 4, height: 4 },
            rules: { name: "NACNST", type: ObjectType.Building, capturable: true, constructionYard: true, power: 0 },
        };
        const teslaCoil: any = {
            id: 501,
            name: "TESLA",
            owner: "enemy",
            type: ObjectType.Building,
            hitPoints: 600,
            maxHitPoints: 600,
            tile: { rx: 71, ry: 51 },
            rules: { name: "TESLA", type: ObjectType.Building, primary: "TeslaZap" },
            primaryWeapon: { maxRange: 8.5, projectileRules: { isAntiGround: true } },
        };

        let includeTesla = false;
        const planGame: any = {
            getCurrentTick: () => 6000,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({ name: n, isCombatant: true }),
            getVisibleUnits: (_n: string, rel: string) =>
                rel === "enemy" ? (includeTesla ? [500, 501] : [500]) : [],
            getUnitData: (id: number) => (id === 500 ? enemyConYard : id === 501 ? teslaCoil : undefined),
            mapApi: {
                getRealMapSize: () => ({ width: 100, height: 100 }),
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                isVisibleTile: () => true,
                hasBridgeOnTile: () => false,
                isPassableTile: () => true,
                findPath: (_s: any, start: any, end: any) => [end, start],
            },
        };

        // 1. Unshielded ConYard yields a 3-waypoint map-edge flank route to its rear side (rx >= 74)
        const plan = planArmoredHeist(planGame, "bot", new Vector2(10, 50), SpeedType.Wheel, new Vector2(40, 50));
        expect(plan).toBeDefined();
        expect(plan!.targetId).toBe(500);
        expect(plan!.waypoints).toHaveLength(3);
        expect(plan!.dropTile.x).toBeGreaterThanOrEqual(74);
        // Lateral waypoint skirts well off the y=50 central battle line
        expect(Math.abs(plan!.waypoints[0].y - 50)).toBeGreaterThanOrEqual(14);

        // 2. Heavy Tesla Coil covering every perimeter tile cleanly vetoes the heist
        includeTesla = true;
        expect(planArmoredHeist(planGame, "bot", new Vector2(10, 50), SpeedType.Wheel, new Vector2(40, 50))).toBeUndefined();
        includeTesla = false;

        // 3. Boarding -> Limbo Passenger Identity Preservation -> Unloading -> Capture -> Emergency Cash-Out Sell
        const engineer: any = {
            id: 201,
            name: "ENGINEER",
            owner: "bot",
            type: ObjectType.Infantry,
            hitPoints: 100,
            maxHitPoints: 100,
            isIdle: true,
            tile: { rx: 12, ry: 50 },
            rules: { name: "ENGINEER", type: ObjectType.Infantry },
        };
        const ifv: any = {
            id: 202,
            name: "FV",
            owner: "bot",
            type: ObjectType.Vehicle,
            hitPoints: 200,
            maxHitPoints: 200,
            passengerSlotCount: 0,
            isIdle: true,
            canMove: true,
            tile: { rx: 13, ry: 50 },
            rules: { name: "FV", type: ObjectType.Vehicle, speedType: SpeedType.Wheel },
        };
        let engineerInLimbo = false;
        let tick = 6000;
        const orders: any[][] = [];
        const soldBuildings: number[] = [];

        const liveUnits = () => (engineerInLimbo ? [ifv] : [engineer, ifv]);
        const controller = new MissionController(() => {});
        let capturedIdRecorded: number | undefined;

        const mission = new ArmoredHeistMission(
            "armoredHeist_test",
            plan!,
            "ENGINEER",
            "FV",
            new Vector2(10, 50),
            6000,
            (bId) => {
                capturedIdRecorded = bId;
            },
            controller,
            () => {},
        );
        controller.addMission(mission);
        mission.addUnit(engineer.id);
        mission.addUnit(ifv.id);

        const runStep = () => {
            const batcher = new ActionBatcher();
            const res = mission.onAiUpdate({
                difficulty: "brutal",
                game: {
                    ...planGame,
                    getCurrentTick: () => tick,
                    getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                        rel === "enemy" ? [500] : liveUnits().filter((u) => pred(u.rules)).map((u) => u.id),
                    getUnitData: (id: number) => [...liveUnits(), enemyConYard].find((u) => u.id === id),
                    getGameObjectData: (id: number) => [...liveUnits(), enemyConYard].find((u) => u.id === id),
                },
                actionBatcher: batcher,
                player: {
                    name: "bot",
                    actions: {
                        orderUnits: (...args: any[]) => orders.push(args),
                        sellBuilding: (bId: number) => soldBuildings.push(bId),
                    },
                },
            } as any);
            batcher.resolve({ orderUnits: (...args: any[]) => orders.push(args) } as any);
            return res;
        };

        // Step A: Prepare -> Boarding issues EnterTransport
        runStep();
        expect(mission.getState()).toBe("boarding");
        expect(orders).toContainEqual([[201], OrderType.EnterTransport, 202]);

        // Step B: Engineer enters limbo inside IFV -> transitions to flanking along map edge
        orders.length = 0;
        engineerInLimbo = true;
        ifv.passengerSlotCount = 1;
        mission.removeUnit(engineer.id);
        tick = 6030;
        runStep();
        expect(mission.getState()).toBe("flanking");
        expect(orders).toContainEqual([[202], OrderType.Move, plan!.waypoints[0].x, plan!.waypoints[0].y]);

        // Step C: IFV traverses flank waypoints [0] -> [1] -> rear drop zone -> issues DeploySelected to unload
        ifv.tile = { rx: plan!.waypoints[0].x, ry: plan!.waypoints[0].y };
        tick = 6150;
        runStep();
        ifv.tile = { rx: plan!.waypoints[1].x, ry: plan!.waypoints[1].y };
        tick = 6220;
        runStep();
        orders.length = 0;
        ifv.tile = { rx: plan!.dropTile.x, ry: plan!.dropTile.y };
        tick = 6300;
        runStep();
        expect(mission.getState()).toBe("unloading");
        expect(orders).toContainEqual([[202], OrderType.DeploySelected]);

        // Step D: Engineer unlimbos at drop zone -> immediately reclaimed by exact ID and ordered to Capture ConYard #500
        orders.length = 0;
        engineerInLimbo = false;
        ifv.passengerSlotCount = 0;
        engineer.tile = { rx: plan!.dropTile.x, ry: plan!.dropTile.y };
        tick = 6312;
        expect(runStep()).toEqual({ type: "requestSpecific", unitIds: [201], priority: 96 });
        mission.addUnit(engineer.id);
        tick = 6314;
        runStep();
        expect(mission.getState()).toBe("capturing");
        expect(orders).toContainEqual([[201], OrderType.Capture, 500]);

        // Step E: Ownership flips to bot -> mission records capture & disbands cleanly, and Factory sells under enemy tank threat!
        enemyConYard.owner = "bot";
        tick = 6330;
        expect(runStep()).toEqual({ type: "disband", reason: "captured" });
        expect(capturedIdRecorded).toBe(500);

        const factory = new ArmoredHeistMissionFactory();
        (factory as any).capturedWatch.set(500, { capTick: 6330, bunkersPlaced: 0 });
        const enemyRefinery: any = {
            id: 601,
            name: "NAREFN",
            owner: "enemy",
            type: ObjectType.Building,
            hitPoints: 1000,
            maxHitPoints: 1000,
            tile: { rx: 76, ry: 50 },
            rules: { name: "NAREFN", type: ObjectType.Building, refinery: true },
        };
        const closingEnemyTank: any = {
            id: 600,
            name: "HTNK",
            owner: "enemy",
            type: ObjectType.Vehicle,
            hitPoints: 400,
            maxHitPoints: 400,
            tile: { rx: 74, ry: 50 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
        };
        const placedBunkers: [string, number, number][] = [];
        let readyPillbox = true;

        // First cycle after capture: READY Pillbox slams right onto enemy Refinery (`rx >= 73`), BEFORE selling the ConYard!
        factory.maybeCreateMissions(
            {
                difficulty: "brutal",
                game: {
                    ...planGame,
                    canPlaceBuilding: () => true,
                    getCurrentTick: () => 6360,
                    getPlayerData: () => ({ name: "bot", credits: 500, country: { name: "Americans" }, power: { isLowPower: false } }),
                    getVisibleUnits: (_n: string, rel: string) => (rel === "enemy" ? [600, 601] : [500]),
                    getUnitData: (id: number) =>
                        id === 500 ? enemyConYard : id === 600 ? closingEnemyTank : id === 601 ? enemyRefinery : undefined,
                },
                player: {
                    name: "bot",
                    actions: {
                        placeBuilding: (name: string, rx: number, ry: number) => {
                            placedBunkers.push([name, rx, ry]);
                            readyPillbox = false;
                        },
                        sellBuilding: (bId: number) => soldBuildings.push(bId),
                    },
                    production: {
                        getAvailableObjects: () => [],
                        getQueueData: () =>
                            readyPillbox
                                ? { status: QueueStatus.Ready, items: [{ rules: { name: "GAPILL", type: ObjectType.Building } }] }
                                : { status: QueueStatus.Idle, items: [] },
                    },
                },
            } as any,
            controller,
            () => {},
        );
        expect(placedBunkers).toHaveLength(1);
        expect(placedBunkers[0][0]).toBe("GAPILL");
        expect(placedBunkers[0][1]).toBeGreaterThanOrEqual(73);
        expect(soldBuildings).toEqual([]);

        // Second cycle (6 ticks later): with offensive Pillbox placed and enemy tank closing in, ConYard sells for +$1500!
        factory.maybeCreateMissions(
            {
                difficulty: "brutal",
                game: {
                    ...planGame,
                    canPlaceBuilding: () => true,
                    getCurrentTick: () => 6366,
                    getPlayerData: () => ({ name: "bot", credits: 500, country: { name: "Americans" }, power: { isLowPower: false } }),
                    getVisibleUnits: (_n: string, rel: string) => (rel === "enemy" ? [600, 601] : [500]),
                    getUnitData: (id: number) =>
                        id === 500 ? enemyConYard : id === 600 ? closingEnemyTank : id === 601 ? enemyRefinery : undefined,
                },
                player: {
                    name: "bot",
                    actions: { sellBuilding: (bId: number) => soldBuildings.push(bId) },
                    production: {
                        getAvailableObjects: () => [],
                        getQueueData: () => ({ status: QueueStatus.Idle, items: [] }),
                    },
                },
            } as any,
            controller,
            () => {},
        );
        expect(soldBuildings).toEqual([500]);
    });

    test("Multi-prong feint hit-and-pull lure, active Harvester tank escort rescue, and wide concave formation", () => {
        // 1. MinerEscort detects real enemy tank/Terror Drone raiding our Harvester while ignoring harmless scout dogs
        const miner: any = {
            id: 1,
            name: "CMIN",
            owner: "bot",
            type: ObjectType.Vehicle,
            hitPoints: 900,
            maxHitPoints: 1000,
            isWarpedOut: false,
            tile: { rx: 30, ry: 20 },
            rules: { name: "CMIN", harvester: true },
        };
        const enemyDog: any = {
            id: 50,
            name: "DOG",
            owner: "enemy",
            type: ObjectType.Infantry,
            hitPoints: 100,
            maxHitPoints: 100,
            tile: { rx: 31, ry: 20 },
            rules: { name: "DOG", type: ObjectType.Infantry, isSelectableCombatant: true, primary: "DogJaw" },
        };
        const enemyDrone: any = {
            id: 51,
            name: "TERROR",
            owner: "enemy",
            type: ObjectType.Vehicle,
            hitPoints: 100,
            maxHitPoints: 100,
            tile: { rx: 35, ry: 20 },
            rules: { name: "TERROR", type: ObjectType.Vehicle, isSelectableCombatant: true, primary: "DroneJump" },
        };
        const escortGame: any = {
            getCurrentTick: () => 5000,
            getPlayerData: () => ({ name: "bot", startLocation: new Vector2(10, 10) }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [50, 51] : pred(miner.rules) ? [1] : [],
            getUnitData: (id: number) => [miner, enemyDog, enemyDrone].find((u) => u.id === id),
        };
        expect(findHarvesterRaidThreat(escortGame, "bot", [enemyDog])).toBeUndefined();
        expect(findHarvesterRaidThreat(escortGame, "bot", [enemyDog, enemyDrone])?.id).toBe(51);

        // 2. MultiProng Feint squad switches from engaging to 8-tile pull-back luring the instant >= 2 enemy tanks chase!
        const feintTanks: any[] = [1, 2].map((id) => ({
            id,
            name: "MTNK",
            owner: "bot",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            hitPoints: 300,
            maxHitPoints: 300,
            canMove: true,
            isIdle: true,
            isFiring: false,
            isWarpedOut: false,
            tile: { rx: 50, ry: 50 + id },
            rules: { name: "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, speedType: SpeedType.Track },
        }));
        const chasers: any[] = [80, 81].map((id, i) => ({
            id,
            name: "HTNK",
            owner: "enemy",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            hitPoints: 400,
            maxHitPoints: 400,
            tile: { rx: 56, ry: 50 + i },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, harvester: false },
        }));
        const feintMission = new MultiProngMission(
            "feint_test",
            "feint",
            [1, 2],
            new Vector2(10, 50),
            new Vector2(50, 50),
            new Vector2(70, 50),
            5000,
            () => false,
            () => {},
        );
        feintMission.addUnit(1);
        feintMission.addUnit(2);

        const feintOrders: any[][] = [];
        const batcher = new ActionBatcher();
        const feintGame: any = {
            getCurrentTick: () => 5030,
            getVisibleUnits: (_n: string, rel: string) => (rel === "enemy" ? [80, 81] : [1, 2]),
            getUnitData: (id: number) => [...feintTanks, ...chasers].find((u) => u.id === id),
            getGameObjectData: (id: number) => [...feintTanks, ...chasers].find((u) => u.id === id),
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                hasBridgeOnTile: () => false,
                isPassableTile: () => true,
            },
        };
        // First step transitions claiming -> engaging; second step sees 2 chasing Rhinos -> switches to `feint:luring` pull-back!
        feintMission.onAiUpdate({
            difficulty: "brutal",
            game: feintGame,
            actionBatcher: batcher,
            player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        } as any);
        feintMission.onAiUpdate({
            difficulty: "brutal",
            game: feintGame,
            actionBatcher: batcher,
            player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        } as any);
        batcher.resolve({ orderUnits: (...args: any[]) => feintOrders.push(args) } as any);
        expect(feintMission.getState()).toBe("feint:luring");
        expect(feintOrders.some((o) => o[1] === OrderType.Move && o[2] < 50)).toBe(true);

        // 3. MultiProng Pincer wing marches wide via flankWaypoint, then dynamically enters `pincer:luring` if locally outnumbered!
        const pincerMission = new MultiProngMission(
            "pincer_test",
            "pincer",
            [1, 2],
            new Vector2(10, 50),
            new Vector2(45, 70),
            new Vector2(70, 55),
            5000,
            () => true,
            () => {},
        );
        pincerMission.addUnit(1);
        pincerMission.addUnit(2);
        const thirdChaser: any = { ...chasers[0], id: 82, tile: { rx: 55, ry: 52 } };
        let currentEnemies = [chasers[0]]; // Only 1 enemy tank (not outnumbered -> keeps advancing along flank!)
        const pincerBatcher = new ActionBatcher();
        const pincerGame: any = {
            ...feintGame,
            getVisibleUnits: (_n: string, rel: string) => (rel === "enemy" ? currentEnemies.map((e) => e.id) : [1, 2]),
            getUnitData: (id: number) => [...feintTanks, ...chasers, thirdChaser].find((u) => u.id === id),
            getGameObjectData: (id: number) => [...feintTanks, ...chasers, thirdChaser].find((u) => u.id === id),
        };
        pincerMission.onAiUpdate({
            difficulty: "brutal",
            game: pincerGame,
            actionBatcher: pincerBatcher,
            player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        } as any);
        expect(pincerMission.getState()).toBe("pincer:advancing");
        pincerMission.onAiUpdate({
            difficulty: "brutal",
            game: pincerGame,
            actionBatcher: pincerBatcher,
            player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        } as any);
        expect(pincerMission.getState()).toBe("pincer:advancing");

        // Now 3 enemy Rhinos converge on our 2-tank flank wing -> immediately switches to `pincer:luring` guerrilla pull-back!
        currentEnemies = [...chasers, thirdChaser];
        pincerMission.onAiUpdate({
            difficulty: "brutal",
            game: pincerGame,
            actionBatcher: pincerBatcher,
            player: { name: "bot" },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        } as any);
        expect(pincerMission.getState()).toBe("pincer:luring");
    });

    test("Spatial Battlefield Field + Continuous Utility Engine: terrain high-ground, vector raid intercept, balanced ore utility, French Grand Cannon Matrix, MCV relocation, and Soviet opening spider", () => {
        // 1. Terrain Topology: high-ground plateau (z=4) overlooking ramp/low-ground (z=0) scores highGroundBonus & attracts staging!
        const terrainGame: any = {
            getCurrentTick: () => 600,
            getPlayers: () => ["bot", "enemy"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({
                name: n,
                isCombatant: true,
                country: { name: "French", side: 0 },
                credits: 2000,
                power: { total: 400, drain: 150, isLowPower: false },
                startLocation: n === "bot" ? new Vector2(18, 20) : new Vector2(80, 20),
            }),
            getVisibleUnits: () => [],
            getUnitData: () => undefined,
            getGameObjectData: () => undefined,
            mapApi: {
                getRealMapSize: () => ({ width: 96, height: 64 }),
                getStartingLocations: () => [new Vector2(18, 20), new Vector2(80, 20)],
                isVisibleTile: () => false,
                hasBridgeOnTile: () => false,
                isPassableTile: (t: any) => !t.blocked,
                getTile: (rx: number, ry: number) => {
                    if (rx < 0 || ry < 0 || rx >= 96 || ry >= 64) return undefined;
                    // High-ground cliff plateau at rx 20..27, ry 16..27 (z=4) overlooking ramp at rx 28..31
                    const isPlateau = rx >= 20 && rx <= 27 && ry >= 16 && ry <= 27;
                    const isRamp = rx >= 28 && rx <= 31 && ry >= 20 && ry <= 23;
                    const isCliffWall = rx === 28 && !(ry >= 20 && ry <= 23) && ry >= 16 && ry <= 27;
                    return {
                        id: `${rx},${ry}`,
                        rx,
                        ry,
                        z: isPlateau ? 4 : 0,
                        rampType: isRamp ? 1 : 0,
                        landType: isCliffWall ? LandType.Cliff : LandType.Clear,
                        blocked: isCliffWall,
                    };
                },
            },
        };
        const plateauSample = sampleBattlefieldAt(terrainGame, "bot", 25, 22);
        const lowFlatSample = sampleBattlefieldAt(terrainGame, "bot", 44, 22);
        expect(plateauSample.highGroundBonus).toBeGreaterThan(lowFlatSample.highGroundBonus);
        const stagedAnchor = selectTerrainAdvantageStagingPoint(terrainGame, terrainGame.getPlayerData("bot"), new Vector2(21, 22));
        expect(stagedAnchor.x).toBeLessThanOrEqual(27);
        expect(stagedAnchor.x).toBeGreaterThanOrEqual(20);

        // 2. Enemy Movement Vector Prediction + Zero Peacetime Miner Escort Tax:
        let simTick = 1000;
        const ownMiner: any = {
            id: 1,
            name: "CMIN",
            owner: "bot",
            hitPoints: 1000,
            maxHitPoints: 1000,
            isWarpedOut: false,
            tile: { rx: 20, ry: 20 },
            rules: { name: "CMIN", harvester: true },
        };
        const ownTanks: any[] = Array.from({ length: 12 }, (_, i) => ({
            id: 10 + i,
            name: "MTNK",
            owner: "bot",
            type: ObjectType.Vehicle,
            hitPoints: 300,
            maxHitPoints: 300,
            canMove: true,
            passengerSlotCount: 0,
            isWarpedOut: false,
            tile: { rx: 24, ry: 20 + (i % 3) },
            rules: { name: "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, speedType: SpeedType.Track },
        }));
        const enemyRaider: any = {
            id: 99,
            name: "DRON",
            owner: "enemy",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            hitPoints: 100,
            maxHitPoints: 100,
            tile: { rx: 46, ry: 20 },
            rules: { name: "DRON", type: ObjectType.Vehicle, isSelectableCombatant: true, primary: "DroneJump" },
        };
        let enemyVisible = false;
        const vectorGame: any = {
            ...terrainGame,
            getCurrentTick: () => simTick,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") return enemyVisible ? [99] : [];
                return [ownMiner, ...ownTanks].filter((u) => pred(u.rules)).map((u) => u.id);
            },
            getUnitData: (id: number) => [ownMiner, ...ownTanks, enemyRaider].find((u) => u.id === id),
            getGameObjectData: (id: number) => [ownMiner, ...ownTanks, enemyRaider].find((u) => u.id === id),
        };
        const controller = new MissionController(() => {});
        const escort = new MinerEscortMission(controller, () => undefined, () => {});
        controller.addMission(escort);
        // Peacetime with 12 tanks: 0 standing guards held!
        const peaceAction: any = escort.onAiUpdate({
            difficulty: "brutal",
            game: vectorGame,
            actionBatcher: new ActionBatcher(),
            player: { name: "bot" },
        } as any);
        expect(peaceAction.type).toBe("noop");
        expect(escort.getUnitIds().length).toBe(0);

        // Now enemy Rhino at rx=46 -> rx=40 (20 tiles away, OUTSIDE 12-tile static radius, driving west toward miner at rx=20!)
        simTick = 1006;
        enemyVisible = true;
        updateEnemyIntel(vectorGame, "bot");
        simTick = 1030;
        enemyRaider.tile = { rx: 40, ry: 20 };
        updateEnemyIntel(vectorGame, "bot");
        const predicted = predictIncomingThreatsToPoint(vectorGame, "bot", new Vector2(20, 20), 12, 30, 13);
        expect(predicted.map((u) => u.id)).toContain(99);
        const interceptAction: any = escort.onAiUpdate({
            difficulty: "brutal",
            game: vectorGame,
            actionBatcher: new ActionBatcher(),
            player: { name: "bot" },
        } as any);
        expect(interceptAction.type).toBe("requestSpecific");

        // 3. Risk-Distance-Yield Mining Balance: close safe lush Gold Ore beats a far/contested 38-tile gem warzone!
        const lushCloseOre: any = {
            id: "home_ore",
            oreValue: 3000,
            gemValue: 0,
            isGem: false,
            isServed: true,
            isSafe: true,
            dangerScore: 0,
            distToStart: 7,
            distToRefinery: 7,
        };
        const farContestedGems: any = {
            id: "mid_gems",
            oreValue: 0,
            gemValue: 2000,
            isGem: true,
            isServed: false,
            isSafe: true,
            dangerScore: 38,
            distToStart: 38,
            distToRefinery: 38,
        };
        expect(scoreResourcePatchUtility(lushCloseOre, 0, false)).toBeGreaterThan(
            scoreResourcePatchUtility(farContestedGems, 30, false),
        );

        // 4. French Grand Cannon Matrix + Proactive Power Buffer + Interlocking Spacing:
        const frenchObjects: any[] = [
            { id: 1, name: "GACNST", owner: "bot", tile: { rx: 16, ry: 20, z: 0 }, foundation: { width: 4, height: 4 }, rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true, baseNormal: true } },
            { id: 2, name: "GAREFN", owner: "bot", tile: { rx: 20, ry: 24, z: 0 }, foundation: { width: 4, height: 3 }, rules: { name: "GAREFN", type: ObjectType.Building, refinery: true, baseNormal: true } },
            { id: 3, name: "GAREFN", owner: "bot", tile: { rx: 22, ry: 16, z: 0 }, foundation: { width: 4, height: 3 }, rules: { name: "GAREFN", type: ObjectType.Building, refinery: true, baseNormal: true } },
            { id: 4, name: "GAWEAP", owner: "bot", tile: { rx: 14, ry: 14, z: 0 }, foundation: { width: 4, height: 3 }, rules: { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true, baseNormal: true } },
            { id: 5, name: "GAAIRC", owner: "bot", tile: { rx: 14, ry: 25, z: 0 }, foundation: { width: 2, height: 2 }, rules: { name: "GAAIRC", type: ObjectType.Building, baseNormal: true } },
            { id: 6, name: "GTGCAN", owner: "bot", tile: { rx: 24, ry: 20, z: 4 }, foundation: { width: 2, height: 2 }, rules: { name: "GTGCAN", type: ObjectType.Building, primary: "GrandCannonWeapon", baseNormal: false } },
            ...[30, 31, 32].map((id) => ({ id, name: "CMIN", owner: "bot", tile: { rx: 22, ry: 22 }, rules: { name: "CMIN", harvester: true } })),
            ...[40, 41, 42, 43, 44, 45].map((id) => ({ id, name: "MTNK", owner: "bot", tile: { rx: 25, ry: 20 }, rules: { name: "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } })),
        ];
        const frenchGame: any = {
            ...terrainGame,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : frenchObjects.filter((o) => pred(o.rules)).map((o) => o.id),
            getUnitData: (id: number) => frenchObjects.find((o) => o.id === id),
            getGameObjectData: (id: number) => frenchObjects.find((o) => o.id === id),
            getBuildingPlacementData: () => ({ foundation: { width: 2, height: 2 }, foundationCenter: new Vector2(1, 1) }),
            canPlaceBuilding: () => true,
            mapApi: {
                ...terrainGame.mapApi,
                getTilesInRect: (rect: any) => {
                    const out = [];
                    for (let x = rect.x; x < rect.x + rect.width; x++) {
                        for (let y = rect.y; y < rect.y + rect.height; y++) {
                            const t = terrainGame.mapApi.getTile(x, y);
                            if (t) out.push(t);
                        }
                    }
                    return out;
                },
            },
        };
        const frenchPlayer = frenchGame.getPlayerData("bot");
        expect(getRequiredMatrixPowerBuffer(frenchGame, frenchPlayer)).toBe(125);
        // Even with 1 GTGCAN already built, France builds GTGCAN #2 (interlocking matrix) + GAPILL blind-spot screen!
        expect(evaluateDefenseMatrixPriority(frenchGame, frenchPlayer, { name: "GTGCAN", power: -100, cost: 2000 } as any, false)).toBeGreaterThan(50);
        expect(evaluateDefenseMatrixPriority(frenchGame, frenchPlayer, { name: "GAPILL", power: -15, cost: 500 } as any, false)).toBe(54);
        const secondCannonTile = selectOptimalDefenseMatrixTile(
            frenchGame,
            frenchPlayer,
            { name: "GTGCAN", type: ObjectType.Building, adjacent: 4, power: -100 } as any,
        );
        expect(secondCannonTile).toBeDefined();
        const distBetweenCannons = Math.hypot(secondCannonTile!.rx - 24, secondCannonTile!.ry - 20);
        expect(distBetweenCannons).toBeGreaterThanOrEqual(4.2);

        // 5. MCV Relocation (`拉基地开二矿`): triggers when home ore is depleted and rich safe 2nd patch sits 24 tiles out!
        const mcvPatches = [
            { tile: { rx: 42, ry: 20, z: 0 }, ore: 0, gems: 35 },
            { tile: { rx: 43, ry: 20, z: 0 }, ore: 0, gems: 35 },
        ];
        const mcvObjects = frenchObjects.filter((o) => o.name !== "GTGCAN"); // 2 Refineries, 1 Factory, 3 Miners, 6 Tanks
        mcvObjects[0].hitPoints = 1000;
        mcvObjects[0].maxHitPoints = 1000;
        const mcvGame: any = {
            ...frenchGame,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : mcvObjects.filter((o) => pred(o.rules)).map((o) => o.id),
            getUnitData: (id: number) => mcvObjects.find((o) => o.id === id),
            getGameObjectData: (id: number) => mcvObjects.find((o) => o.id === id),
            mapApi: {
                ...frenchGame.mapApi,
                isVisibleTile: () => true,
                getAllTilesResourceData: () => mcvPatches,
                getTileResourceData: (t: any) => mcvPatches.find((p) => p.tile.rx === t?.rx && p.tile.ry === t?.ry),
                findPath: (_s: any, start: any, end: any) => [start, end],
            },
        };
        const mcvPlan = evaluateMcvRelocationPlan(mcvGame, mcvGame.getPlayerData("bot"));
        expect(mcvPlan).toBeDefined();
        expect(mcvPlan!.reason).toBe("natural-expansion");
        const mcvMission = new McvRelocateMission("mcv_test", mcvPlan!, new Vector2(16, 20), [], 4000, () => {});
        const packOrders: any[][] = [];
        mcvMission.onAiUpdate({
            difficulty: "brutal",
            game: mcvGame,
            actionBatcher: new ActionBatcher(),
            player: { name: "bot", actions: { orderUnits: (...args: any[]) => packOrders.push(args) } },
            matchAwareness: { getHostilesNearPoint2d: () => [] },
        } as any);
        expect(packOrders.some((o) => o[0][0] === 1 && o[1] === OrderType.Move)).toBe(true);

        // 6. Soviet Opening Spider (`开局蜘蛛`) Disruption ROI: active at tick 4600 on 2-refinery setup before enemy has Depot!
        const sovUnits: any[] = [
            { id: 1, name: "NAREFN", owner: "sov", rules: { name: "NAREFN", refinery: true } },
            { id: 2, name: "NAREFN", owner: "sov", rules: { name: "NAREFN", refinery: true } },
            { id: 3, name: "HARV", owner: "sov", rules: { name: "HARV", harvester: true } },
            { id: 4, name: "HARV", owner: "sov", rules: { name: "HARV", harvester: true } },
            { id: 5, name: "HTNK", owner: "sov", rules: { name: "HTNK", type: ObjectType.Vehicle } },
            { id: 6, name: "HTNK", owner: "sov", rules: { name: "HTNK", type: ObjectType.Vehicle } },
        ];
        const sovGame: any = {
            ...terrainGame,
            getCurrentTick: () => 4600,
            getPlayers: () => ["sov", "enemy"],
            getPlayerData: (n = "sov") =>
                n === "sov"
                    ? { name: "sov", isCombatant: true, country: { name: "Russians", side: 1 }, credits: 900, startLocation: new Vector2(18, 20) }
                    : { name: "enemy", isCombatant: true, country: { name: "Americans", side: 0 }, credits: 900, startLocation: new Vector2(80, 20) },
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : sovUnits.filter((u) => pred(u.rules)).map((u) => u.id),
        };
        expect(evaluateTerrorDroneProductionPriority(sovGame, sovGame.getPlayerData(), 0, 0, false)).toBe(89);

        // 7. Anti-Heist Pocket Bunker (`手里捏地堡见偷秒拍`) + ConYard Pack-Dodge (`秒收基地躲敌工程师`):
        const ownCy: any = { id: 1, name: "NACNST", owner: "sov", tile: { rx: 20, ry: 20 }, rules: { name: "NACNST", constructionYard: true } };
        const ownWf: any = { id: 2, name: "NAWEAP", owner: "sov", tile: { rx: 28, ry: 20 }, rules: { name: "NAWEAP", weaponsFactory: true } };
        const enemyEng: any = {
            id: 77,
            name: "ENGINEER",
            owner: "enemy",
            hitPoints: 100,
            maxHitPoints: 100,
            isWarpedOut: false,
            tile: { rx: 23, ry: 21 },
            rules: { name: "ENGINEER", type: ObjectType.Infantry, isSelectableCombatant: true },
        };
        let engSpotted = false;
        const pocketGame: any = {
            getCurrentTick: () => 5000,
            getPlayerData: () => ({ name: "sov", country: { name: "Russians", side: 1 } }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? (engSpotted && pred(enemyEng.rules) ? [77] : []) : [ownCy, ownWf].filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [ownCy, ownWf, enemyEng].find((u) => u.id === id),
            getGameObjectData: (id: number) => [ownCy, ownWf, enemyEng].find((u) => u.id === id),
        };
        // Peaceful base with held pocket bunker -> holds Ready NALASR in pocket (`true`) at 0 power drain!
        markHoldingHeistBunker(pocketGame, "sov", 5500);
        expect(isHoldingHeistBunker(pocketGame, "sov", "NALASR")).toBe(true);
        // Enemy Engineer enters base -> immediately overrides hold (`false`) for 0-tick defensive slam AND packs ConYard if uncovered!
        engSpotted = true;
        expect(isHoldingHeistBunker(pocketGame, "sov", "NALASR")).toBe(false);
        const dodgeOrders: any[][] = [];
        defendOwnConYardAgainstHeist({
            difficulty: "brutal",
            game: pocketGame,
            player: { name: "sov", actions: { orderUnits: (...args: any[]) => dodgeOrders.push(args) } },
        } as any);
        expect(dodgeOrders.some((o) => o[0][0] === 1 && o[1] === OrderType.Move)).toBe(true);

        // 8. AssetMicroDirector: Body-block bunker slam + Doomed-bunker last-frame salvage + Cash-stall idle bunker & dry refinery liquidation!
        const blockFactory: any = { id: 10, name: "NAWEAP", owner: "sov", hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 20, z: 0 }, foundation: { width: 4, height: 3 }, rules: { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true, baseNormal: true } };
        const attackingTank: any = { id: 88, name: "FV", owner: "enemy", type: ObjectType.Vehicle, hitPoints: 200, maxHitPoints: 200, tile: { rx: 28, ry: 21, z: 0 }, rules: { name: "FV", type: ObjectType.Vehicle, isSelectableCombatant: true } };
        const slamGame: any = {
            ...frenchGame,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? (pred(attackingTank.rules) ? [88] : []) : [blockFactory].filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [blockFactory, attackingTank].find((u) => u.id === id),
            getGameObjectData: (id: number) => [blockFactory, attackingTank].find((u) => u.id === id),
            getBuildingPlacementData: () => ({ foundation: { width: 1, height: 1 }, foundationCenter: new Vector2(0, 0) }),
        };
        const blockTile = selectAntiHeistBunkerSlamTile(slamGame, { name: "sov" } as any, { name: "NALASR", type: ObjectType.Building, adjacent: 4 } as any);
        expect(blockTile).toBeDefined();
        // Body-block tile lands between NAWEAP (rx=20..23) and attacking tank (rx=28), clear of exit lane!
        expect(blockTile!.rx).toBeGreaterThanOrEqual(22);
        expect(blockTile!.rx).toBeLessThanOrEqual(27);

        let dirTick = 4200;
        const soldIds: number[] = [];
        const bunkerUnit: any = { id: 30, name: "NALASR", owner: "sov", hitPoints: 400, maxHitPoints: 400, tile: { rx: 18, ry: 18 }, rules: { name: "NALASR", type: ObjectType.Building } };
        const activeRef: any = { id: 31, name: "NAREFN", owner: "sov", hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 26 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } };
        const activeRefTwo: any = { id: 34, name: "NAREFN", owner: "sov", hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 24, ry: 26 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } };
        const dryOldRef: any = { id: 32, name: "NAREFN", owner: "sov", hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 60, ry: 60 }, rules: { name: "NAREFN", type: ObjectType.Building, refinery: true } };
        const soleMiner: any = { id: 33, name: "HARV", owner: "sov", hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 20, ry: 30 }, rules: { name: "HARV", harvester: true } };
        let liveBlds = [blockFactory, bunkerUnit, activeRef, activeRefTwo, dryOldRef];
        const dirGame: any = {
            getCurrentTick: () => dirTick,
            getPlayerData: () => ({ name: "sov", credits: 80, power: { total: 300, drain: 150, isLowPower: false }, startLocation: new Vector2(20, 20) }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : [...liveBlds, soleMiner].filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [...liveBlds, soleMiner].find((u) => u.id === id),
            getGameObjectData: (id: number) => [...liveBlds, soleMiner].find((u) => u.id === id),
            mapApi: {
                isVisibleTile: () => true,
                getAllTilesResourceData: () => [{ tile: { rx: 20, ry: 30, z: 0 }, ore: 20, gems: 0 }],
            },
        };
        const dirCtx: any = {
            difficulty: "brutal",
            game: dirGame,
            player: {
                name: "sov",
                production: { getQueueData: () => ({ status: QueueStatus.OnHold, items: [] }) },
                actions: { sellBuilding: (id: number) => { soldIds.push(id); liveBlds = liveBlds.filter((b) => b.id !== id); }, orderUnits: () => {} },
            },
        };
        // Step A: Cash-stalled (`credits=80`, `QueueStatus.OnHold`) with 0 enemies -> sells idle bunker #30 first!
        runAssetMicroDirector(dirCtx, () => {});
        expect(soldIds).toContain(30);

        // Step B: Still cash-stalled 42 ticks later with 2 Refineries (1 dry at 60,60; 1 active at 20,26) and only 1 Miner -> sells dry #32, keeps #31!
        dirTick = 4242;
        runAssetMicroDirector(dirCtx, () => {});
        expect(soldIds).toContain(32);
        expect(soldIds).not.toContain(31);

        // Step C: Doomed building under rapid focus fire (`400 -> 45` HP = 11.2% HP) -> salvage-sold on final frame!
        const doomedBunker: any = { id: 35, name: "NALASR", owner: "sov", hitPoints: 400, maxHitPoints: 400, tile: { rx: 22, ry: 22 }, rules: { name: "NALASR", type: ObjectType.Building } };
        liveBlds.push(doomedBunker);
        dirTick = 4290;
        dirCtx.player.production.getQueueData = () => ({ status: QueueStatus.Idle, items: [] });
        runAssetMicroDirector(dirCtx, () => {});
        doomedBunker.hitPoints = 45;
        dirTick = 4296;
        runAssetMicroDirector(dirCtx, () => {});
        expect(soldIds).toContain(35);
    });

    test("pro macro refinery-sell harvester boom, 4-5 war factories, parasite instant cure & 3-gate tech capture", () => {
        const richTiles = Array.from({ length: 40 }, (_, idx) => ({
            tile: { rx: 20 + (idx % 10), ry: 20 + Math.floor(idx / 10), z: 0 },
            ore: 12,
            gems: idx < 10 ? 8 : 0,
            spawnsOre: idx === 0 || idx === 1,
        }));
        let macroTick = 8400;
        let enemyMinersCount = 0;
        let enemyFactoriesCount = 0;
        const sovPlayer: any = {
            name: "sov",
            country: { name: "Russians", side: 1 },
            credits: 1200,
            power: { total: 400, drain: 200, isLowPower: false },
            startLocation: new Vector2(18, 18),
        };
        const macroGame: any = {
            getCurrentTick: () => macroTick,
            getPlayerData: () => sovPlayer,
            getPlayers: () => ["sov", "enemy"],
            areAlliedPlayers: () => false,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") {
                    const out: number[] = [];
                    if (pred({ harvester: true, type: ObjectType.Vehicle })) {
                        for (let i = 0; i < enemyMinersCount; i++) out.push(200 + i);
                    }
                    if (pred({ weaponsFactory: true, type: ObjectType.Building })) {
                        for (let i = 0; i < enemyFactoriesCount; i++) out.push(300 + i);
                    }
                    return out;
                }
                return [];
            },
            getUnitData: () => undefined,
            getGameObjectData: () => undefined,
            mapApi: {
                getRealMapSize: () => ({ width: 120, height: 120 }),
                isVisibleTile: () => true,
                getAllTilesResourceData: () => richTiles,
            },
        };
        const pool = computeVisibleSafeResourcePool(macroGame, sovPlayer);
        expect(pool.targetMiners).toBeGreaterThanOrEqual(8);
        expect(pool.targetMiners).toBeLessThanOrEqual(10);

        expect(getBrutalThirdRefineryBoost(macroGame, 2, 2, 4, 6, 1750, false, sovPlayer)).toBe(46);
        enemyFactoriesCount = 2;
        enemyMinersCount = 2;
        const fiveEnemyTanksGame: any = {
            ...macroGame,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") {
                    if (pred({ type: ObjectType.Vehicle, isSelectableCombatant: true, harvester: false })) return [1, 2, 3, 4, 5];
                    if (pred({ harvester: true, type: ObjectType.Vehicle })) return [201, 202];
                    if (pred({ weaponsFactory: true, type: ObjectType.Building })) return [301, 302];
                }
                return [];
            },
        };
        expect(getBrutalThirdRefineryBoost(fiveEnemyTanksGame, 2, 2, 4, 6, 900, false, sovPlayer)).toBeUndefined();

        macroTick = 10200;
        expect(getLateWarFloatingFactoryPriority(macroGame, 2, 2, 6, 1950)).toBe(54);
        expect(getLateWarFloatingFactoryPriority(macroGame, 3, 2, 7, 2050)).toBe(52);
        macroTick = 13200;
        expect(getLateWarFloatingFactoryPriority(macroGame, 4, 2, 9, 2400)).toBe(50);

        // Iraqi `NARADR` specialty unlock (`Arabs` -> priority 45 unlocks `DESO` Desolator cleanly!)
        const iraqPlayer: any = { ...sovPlayer, country: { name: "Arabs", side: 1 }, credits: 1500 };
        expect(getBrutalMidLateRadarPriority(macroGame, iraqPlayer, "NARADR", 0, 2, 1, 3, 4, 1500, false)).toBe(45);

        // Bidirectional ~$2,000 Cash Reserve Thermostat: holds surplus unit start when core >= 8 & < $1,750, releases >= $1,750!
        const nineRhinos = Array.from({ length: 9 }, (_, idx) => ({ id: 800 + idx, name: "HTNK", rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true } }));
        const cashBandOwned = [
            { id: 850, name: "NAREFN", rules: { name: "NAREFN", refinery: true } },
            { id: 851, name: "NAREFN", rules: { name: "NAREFN", refinery: true } },
            { id: 852, name: "NAWEAP", rules: { name: "NAWEAP", weaponsFactory: true } },
            { id: 858, name: "NAWEAP", rules: { name: "NAWEAP", weaponsFactory: true } },
            { id: 853, name: "HARV", rules: { name: "HARV", harvester: true } },
            { id: 854, name: "HARV", rules: { name: "HARV", harvester: true } },
            { id: 855, name: "HARV", rules: { name: "HARV", harvester: true } },
            { id: 856, name: "DOG", rules: { name: "DOG" } },
            { id: 857, name: "DOG", rules: { name: "DOG" } },
            ...nineRhinos,
        ];
        const bandGame: any = {
            getCurrentTick: () => 8000,
            getPlayerData: () => ({ ...sovPlayer, credits: 1200 }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                rel === "enemy" ? [] : cashBandOwned.filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: () => undefined,
        };
        // Proportional Tank:Dog cap allows up to 5 dogs (`2 + floor(9/3)`) when funded (>= $1,450), holds at 2 when < $1,450!
        expect(shouldCapMidGameDogs(bandGame, "sov", "DOG")).toBe(true);
        const fundedBandGame: any = { ...bandGame, getPlayerData: () => ({ ...sovPlayer, credits: 2100 }) };
        expect(shouldCapMidGameDogs(fundedBandGame, "sov", "DOG")).toBe(false);

        const reqs = new Map<string, any>([["HTNK", { priority: 60, specificLocation: null }]]);
        applyOperatingCashBandToRequests(
            bandGame,
            bandGame.getPlayerData(),
            { getQueueData: () => ({ status: QueueStatus.Idle, items: [] }) },
            reqs,
        );
        expect(reqs.has("HTNK")).toBe(false);

        let pTick = 3000;
        const cmin: any = {
            id: 501,
            name: "CMIN",
            owner: "allied",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            hitPoints: 1000,
            maxHitPoints: 1000,
            canMove: true,
            tile: { rx: 35, ry: 35, z: 0 },
            rules: { name: "CMIN", type: ObjectType.Vehicle, harvester: true },
        };
        const alliedRef: any = {
            id: 601,
            name: "GAREFN",
            owner: "allied",
            type: ObjectType.Building,
            hitPoints: 1000,
            maxHitPoints: 1000,
            buildStatus: BuildStatus.Ready,
            tile: { rx: 20, ry: 20, z: 0 },
            rules: { name: "GAREFN", type: ObjectType.Building, refinery: true },
        };
        let externalTankNear = false;
        const externalEnemyTank: any = {
            id: 701,
            name: "HTNK",
            owner: "sov",
            type: ObjectType.Vehicle,
            zone: ZoneType.Ground,
            hitPoints: 400,
            maxHitPoints: 400,
            tile: { rx: 38, ry: 35, z: 0 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, primary: "120mm" },
        };
        const parasiteGame: any = {
            getCurrentTick: () => pTick,
            getPlayers: () => ["allied", "sov"],
            areAlliedPlayers: () => false,
            getPlayerData: (n: string) => ({
                name: n,
                country: { name: n === "sov" ? "Russians" : "Americans", side: n === "sov" ? 1 : 0 },
                credits: 900,
                power: { total: 300, drain: 150, isLowPower: false },
            }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") {
                    return externalTankNear && pred(externalEnemyTank.rules) ? [701] : [];
                }
                return [cmin, alliedRef].filter((u) => pred(u.rules)).map((u) => u.id);
            },
            getUnitData: (id: number) => [cmin, alliedRef, externalEnemyTank].find((u) => u.id === id),
            getGameObjectData: (id: number) => [cmin, alliedRef, externalEnemyTank].find((u) => u.id === id),
        };
        updateParasiteWatch(parasiteGame, "allied");
        externalTankNear = true;
        pTick = 3012;
        cmin.hitPoints = 940;
        updateParasiteWatch(parasiteGame, "allied");
        pTick = 3024;
        cmin.hitPoints = 880;
        expect(isVehicleParasiteInfested(parasiteGame, "allied", 501)).toBe(false);

        externalTankNear = false;
        pTick = 3060;
        cmin.hitPoints = 830;
        updateParasiteWatch(parasiteGame, "allied");
        pTick = 3090;
        cmin.hitPoints = 780;
        expect(isVehicleParasiteInfested(parasiteGame, "allied", 501)).toBe(true);
        expect(hasActiveParasiteEmergency(parasiteGame, "allied")).toBe(true);
        expect(
            getBrutalMidLateRadarPriority(
                parasiteGame,
                parasiteGame.getPlayerData("allied"),
                "GADEPT",
                0,
                2,
                1,
                3,
                4,
                900,
                false,
            ),
        ).toBe(68);

        const cminOrders: any[][] = [];
        evacuateLiveDamagedMiners(
            parasiteGame,
            "allied",
            { orderUnits: (...args: any[]) => cminOrders.push(args) },
            [cmin],
            [],
            0.35,
            12,
            14,
        );
        expect(cminOrders.some((o) => o[0][0] === 501 && o[1] === OrderType.Dock && o[2] === 601)).toBe(true);

        pTick = 3120;
        cmin.hitPoints = 850;
        expect(isVehicleParasiteInfested(parasiteGame, "allied", 501)).toBe(false);

        pTick = 3121;
        cmin.hasActiveParasite = true;
        expect(isVehicleParasiteInfested(parasiteGame, "allied", 501)).toBe(true);
        pTick = 3122;
        cmin.hasActiveParasite = false;
        expect(isVehicleParasiteInfested(parasiteGame, "allied", 501)).toBe(false);
        pTick = 3123;
        cmin.hitPoints = 800;
        updateParasiteWatch(parasiteGame, "allied");
        pTick = 3124;
        cmin.hitPoints = 750;
        expect(isVehicleParasiteInfested(parasiteGame, "allied", 501)).toBe(false);

        let engCredits = 350;
        const oilObj: any = { id: 901, name: "CAOILD", owner: "Neutral", tile: { rx: 28, ry: 20, z: 0 }, rules: { name: "CAOILD", capturable: true, produceCashAmount: 20 } };
        const shopObj: any = { id: 902, name: "CAOUTP", owner: "Neutral", tile: { rx: 24, ry: 20, z: 0 }, rules: { name: "CAOUTP", capturable: true, produceCashAmount: 0 } };
        const ownRefUnit: any = { id: 910, name: "NAREFN", owner: "sov", tile: { rx: 18, ry: 18, z: 0 }, rules: { name: "NAREFN", refinery: true } };
        const ownWfUnit: any = { id: 911, name: "NAWEAP", owner: "sov", tile: { rx: 20, ry: 22, z: 0 }, rules: { name: "NAWEAP", weaponsFactory: true } };
        let engTick = 2400;
        const engGame: any = {
            getCurrentTick: () => engTick,
            getPlayerData: () => ({ name: "sov", credits: engCredits, startLocation: new Vector2(18, 18), country: { name: "Russians", side: 1 } }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "hostile") return [oilObj, shopObj].filter((u) => pred(u.rules)).map((u) => u.id);
                if (rel === "enemy") return [];
                return [ownRefUnit, ownWfUnit].filter((u) => pred(u.rules)).map((u) => u.id);
            },
            getUnitData: (id: number) => [oilObj, shopObj, ownRefUnit, ownWfUnit].find((u) => u.id === id),
            getGameObjectData: (id: number) => [oilObj, shopObj, ownRefUnit, ownWfUnit].find((u) => u.id === id),
            mapApi: {
                getRealMapSize: () => ({ width: 80, height: 80 }),
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0, landType: LandType.Clear }),
                isPassableTile: () => true,
            },
        };
        const factory = new EngineerMissionFactory();
        const mc = new MissionController(() => {});
        factory.maybeCreateMissions({ difficulty: "brutal", game: engGame, player: { name: "sov" } } as any, mc, () => {});
        expect(mc.getMissions().length).toBe(0);

        engCredits = 1000;
        engTick = 2500;
        factory.maybeCreateMissions({ difficulty: "brutal", game: engGame, player: { name: "sov" } } as any, mc, () => {});
        expect(mc.getMissions().length).toBe(1);
        expect((mc.getMissions()[0] as any).captureTargetId ?? (mc.getMissions()[0] as any).targetId).toBe(901);
    });

    test("V9 1.006 master upgrades: disguised Mirage detection, opponent doctrine, turret-blind-arc spider & infantry swarm crush", () => {
        // 1. 1.006 Disguised Mirage Tank Detector: static baseline tree is ignored, newly appearing fake tree on explored tile is flagged!
        let mTick = 1000;
        const ownTank: any = { id: 1, name: "HTNK", owner: "sov", type: ObjectType.Vehicle, tile: { rx: 20, ry: 20, z: 0 }, rules: { name: "HTNK" } };
        const realTree: any = { id: 7001, name: "TREE01", type: ObjectType.Terrain, tile: { rx: 21, ry: 20, z: 0 } };
        const fakeMirageTree: any = { id: 7002, name: "TREE02", type: ObjectType.Terrain, tile: { rx: 22, ry: 20, z: 0 } };
        let terrainList: any[] = [realTree];
        const mirageGame: any = {
            getCurrentTick: () => mTick,
            getAllTerrainObjects: () => terrainList.map((t) => t.id),
            getGameObjectData: (id: number) => [ownTank, ...terrainList].find((o) => o.id === id),
            getVisibleUnits: (_n: string, rel: string) => (rel === "self" ? [ownTank.id] : []),
            mapApi: {
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                isVisibleTile: () => true,
            },
        };
        // Tick 1000: `realTree` on `(21,20)` is snapshotted as map baseline; `(22,20)` within 5x5 of `ownTank` is also snapshotted
        expect(updateMirageDetector(mirageGame, "sov")).toEqual([]);
        // Tick 1030: `fakeMirageTree` stops & disguises on explored `(22,20)` -> detected immediately!
        mTick = 1030;
        terrainList = [realTree, fakeMirageTree];
        const detected = getDisguisedMiragesNear(mirageGame, "sov", new Vector2(20, 20), 8);
        expect(detected.map((d) => d.id)).toEqual([7002]);

        // 2. Opponent-Centric Doctrine (`rush_punish_greed` vs 0-tank greed & `siege_tech_vs_turtle` vs Grand Cannon turtle)
        let dTick = 5400;
        let dEnemies: any[] = [
            { id: 100, name: "GACNST", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 72, ry: 74, z: 0 }, foundation: { width: 4, height: 4 }, rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true, capturable: true } },
            { id: 101, name: "GAREFN", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 70, ry: 70, z: 0 }, foundation: { width: 4, height: 3 }, rules: { name: "GAREFN", type: ObjectType.Building, refinery: true, capturable: true } },
            { id: 102, name: "GAREFN", type: ObjectType.Building, hitPoints: 1000, maxHitPoints: 1000, tile: { rx: 75, ry: 70, z: 0 }, foundation: { width: 4, height: 3 }, rules: { name: "GAREFN", type: ObjectType.Building, refinery: true, capturable: true } },
            { id: 103, name: "CMIN", type: ObjectType.Vehicle, tile: { rx: 72, ry: 68, z: 0 }, rules: { name: "CMIN", type: ObjectType.Vehicle, harvester: true } },
            { id: 104, name: "CMIN", type: ObjectType.Vehicle, tile: { rx: 74, ry: 68, z: 0 }, rules: { name: "CMIN", type: ObjectType.Vehicle, harvester: true } },
            { id: 105, name: "CMIN", type: ObjectType.Vehicle, tile: { rx: 76, ry: 68, z: 0 }, rules: { name: "CMIN", type: ObjectType.Vehicle, harvester: true } },
        ];
        const docGame: any = {
            getCurrentTick: () => dTick,
            getPlayers: () => ["sov", "ally"],
            areAlliedPlayers: (a: string, b: string) => a === b,
            getPlayerData: (name: string) => ({ name, startLocation: name === "sov" ? new Vector2(15, 15) : new Vector2(72, 72), credits: 2000, country: { name: name === "sov" ? "Russians" : "French" } }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                (rel === "enemy" ? dEnemies : []).filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => dEnemies.find((u) => u.id === id),
            getGameObjectData: (id: number) => dEnemies.find((u) => u.id === id),
            mapApi: {
                getRealMapSize: () => ({ width: 100, height: 100 }),
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                isPassableTile: () => true,
                isVisibleTile: () => true,
            },
        };
        const greedDoc = evaluateOpponentDoctrine(docGame, "sov");
        expect(greedDoc.doctrine).toBe("rush_punish_greed");
        expect(greedDoc.undefendedHeistTargets.length).toBeGreaterThan(0);

        dTick = 6600;
        dEnemies.push(
            { id: 110, name: "GTGCAN", type: ObjectType.Building, tile: { rx: 66, ry: 66, z: 0 }, foundation: { width: 2, height: 2 }, primaryWeapon: { range: 15, damage: 150 }, rules: { name: "GTGCAN", type: ObjectType.Building, primary: "GrandCannonWeapon" } },
            { id: 111, name: "GAPILL", type: ObjectType.Building, tile: { rx: 68, ry: 70, z: 0 }, foundation: { width: 1, height: 1 }, primaryWeapon: { range: 6, damage: 40 }, rules: { name: "GAPILL", type: ObjectType.Building, primary: "Vulcan" } },
        );
        const turtleDoc = evaluateOpponentDoctrine(docGame, "sov");
        expect(turtleDoc.doctrine).toBe("siege_tech_vs_turtle");

        // 3. Tactical Confidence & Attack/Retreat Corridor Planning
        const ourRhinos: any[] = [1, 2, 3, 4].map((i) => ({
            id: i, name: "HTNK", type: ObjectType.Vehicle, zone: ZoneType.Ground, hitPoints: 400, maxHitPoints: 400, veteranLevel: 1,
            tile: { rx: 20 + i, ry: 20, z: 0 }, rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true },
        }));
        const conf = evaluateEngagementConfidence(docGame, "sov", ourRhinos, new Vector2(45, 45), 14, true, true);
        expect(conf.winConfidence).toBeGreaterThanOrEqual(0.65);
        docGame.mapApi.findPath = (_st: any, from: any, to: any) => [from, to];
        const atkRoute = planAttackCorridor(docGame, "sov", new Vector2(20, 20), new Vector2(55, 55));
        const retRoute = planRetreatCorridor(docGame, "sov", new Vector2(55, 55), new Vector2(15, 15));
        expect(atkRoute).not.toBeNull();
        expect(atkRoute!.waypoints.length).toBeGreaterThan(0);
        expect(retRoute.waypoints.length).toBeGreaterThan(0);

        // 4. Terror Drone (`DRON`) 45°-180° Turret-Blind-Arc Cut-In + Infantry Swarm Crush (ignores Pillbox intimidation!)
        const spider: any = { id: 81, name: "DRON", tile: { rx: 30, ry: 24, z: 0 } };
        const enemyTankNorthTurret: any = { id: 82, name: "MTNK", direction: 0, turretFacing: 0, tile: { rx: 30, ry: 30, z: 0 }, rules: { name: "MTNK", hasTurret: true } };
        const flankPt = computeSpiderBlindArcCutInPoint(docGame, spider, enemyTankNorthTurret);
        expect(flankPt).not.toBeNull();

        const crusherRhino: any = {
            id: 91, name: "HTNK", type: ObjectType.Vehicle, zone: ZoneType.Ground, canMove: true, hitPoints: 400, maxHitPoints: 400,
            tile: { rx: 30, ry: 30, z: 0 }, rules: { name: "HTNK", crusher: true, speedType: SpeedType.Track },
        };
        const giSwarmAndPillbox: any[] = [
            { id: 92, name: "E1", type: ObjectType.Infantry, zone: ZoneType.Ground, hitPoints: 125, maxHitPoints: 125, tile: { rx: 32, ry: 30, z: 0 }, rules: { name: "E1", crushable: true } },
            { id: 93, name: "E1", type: ObjectType.Infantry, zone: ZoneType.Ground, hitPoints: 125, maxHitPoints: 125, tile: { rx: 33, ry: 30, z: 0 }, rules: { name: "E1", crushable: true } },
            { id: 94, name: "GAPILL", type: ObjectType.Building, hitPoints: 400, maxHitPoints: 400, tile: { rx: 34, ry: 30, z: 0 }, primaryWeapon: { range: 6, damage: 40, projectileRules: { isAntiGround: true } }, rules: { name: "GAPILL", primary: "Vulcan" } },
        ];
        const crushPt = getInfantryCrushPoint(crusherRhino, giSwarmAndPillbox, docGame.mapApi, docGame);
        expect(crushPt).not.toBeNull();

        // 5. Allied Mirage-First vs Enemy Armor & `GAOREP` Ore Purifier unlock
        const alliedData: any = { name: "ally", credits: 2600, startLocation: new Vector2(18, 18), country: { name: "Americans" }, power: { total: 600, drain: 250, isLowPower: false } };
        const mgtkRule: any = { name: "MGTK", cost: 1000, type: ObjectType.Vehicle };
        const srefRule: any = { name: "SREF", cost: 1200, type: ObjectType.Vehicle };
        const alliedVsArmorGame: any = {
            getCurrentTick: () => 9000,
            getPlayers: () => ["ally", "sov"],
            areAlliedPlayers: (a: string, b: string) => a === b,
            getPlayerData: () => alliedData,
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) => {
                if (rel === "enemy") {
                    return pred({ type: ObjectType.Vehicle, isSelectableCombatant: true, harvester: false }) ? [1, 2, 3] : [];
                }
                const own = [
                    { name: "GAREFN", refinery: true }, { name: "GAREFN", refinery: true },
                    { name: "GAWEAP", weaponsFactory: true }, { name: "GAWEAP", weaponsFactory: true },
                    { name: "GATECH" },
                    ...Array.from({ length: 5 }, () => ({ name: "CMIN", harvester: true })),
                    ...Array.from({ length: 7 }, () => ({ name: "MTNK", type: ObjectType.Vehicle, isSelectableCombatant: true })),
                ];
                return own.filter((r) => pred(r)).map((_, i) => i + 10);
            },
            getUnitData: () => undefined,
            getGameObjectData: () => undefined,
            mapApi: {
                getRealMapSize: () => ({ width: 120, height: 120 }),
                isVisibleTile: () => true,
                getAllTilesResourceData: () => Array.from({ length: 30 }, (_, idx) => ({ tile: { rx: 20 + (idx % 6), ry: 20 + Math.floor(idx / 6), z: 0 }, ore: 16, gems: 4, spawnsOre: idx < 2 })),
            },
        };
        const techReq = getTechHeavyVehicleRequest(alliedVsArmorGame, alliedData, [mgtkRule, srefRule], false);
        expect(techReq?.name).toBe("MGTK");
        expect(getBrutalMidLateRadarPriority(alliedVsArmorGame, alliedData, "GAOREP", 0, 2, 2, 5, 7, 2600, false)).toBe(44);

        // 6. Decisive All-Out Convergence Window (`>= 10` tanks & `>= 1.6x` enemy tanks -> horn blows!)
        const ownTenTanks = Array.from({ length: 10 }, (_, idx) => ({
            id: 500 + idx,
            name: "HTNK",
            hitPoints: 400,
            maxHitPoints: 400,
            isWarpedOut: false,
            tile: { rx: 25 + idx, ry: 25, z: 0 },
            rules: { name: "HTNK", type: ObjectType.Vehicle, isSelectableCombatant: true, harvester: false },
        }));
        const enemyBaseBuilding = {
            id: 601,
            name: "GACNST",
            type: ObjectType.Building,
            hitPoints: 1000,
            maxHitPoints: 1000,
            tile: { rx: 80, ry: 80, z: 0 },
            foundation: { width: 4, height: 4 },
            rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true },
        };
        const decisiveGame: any = {
            getCurrentTick: () => 9600,
            getPlayers: () => ["sov", "ally"],
            areAlliedPlayers: (a: string, b: string) => a === b,
            getPlayerData: (name: string) => ({ name, startLocation: name === "sov" ? new Vector2(18, 18) : new Vector2(80, 80), credits: 1500, country: { name: name === "sov" ? "Russians" : "Americans" } }),
            getVisibleUnits: (_n: string, rel: string, pred = (_r: any) => true) =>
                (rel === "enemy" ? [enemyBaseBuilding] : ownTenTanks).filter((u) => pred(u.rules)).map((u) => u.id),
            getUnitData: (id: number) => [...ownTenTanks, enemyBaseBuilding].find((u) => u.id === id),
            getGameObjectData: (id: number) => [...ownTenTanks, enemyBaseBuilding].find((u) => u.id === id),
            mapApi: {
                getRealMapSize: () => ({ width: 100, height: 100 }),
                getTile: (rx: number, ry: number) => ({ rx, ry, z: 0 }),
                isPassableTile: () => true,
                isVisibleTile: () => true,
            },
        };
        expect(isDecisiveAllOutWindow(decisiveGame, "sov")).toBe(true);
        // 7. Soviet Iron Curtain (`NAIRON`) priority unlocks both vs Fortified Turtle (`58`) and as Mid-Late 4-miner/7-tank finisher (`52`)!
        expect(getBrutalMidLateRadarPriority(decisiveGame, decisiveGame.getPlayerData("sov"), "NAIRON", 0, 2, 2, 4, 7, 1800, false)).toBe(52);
    });
});
