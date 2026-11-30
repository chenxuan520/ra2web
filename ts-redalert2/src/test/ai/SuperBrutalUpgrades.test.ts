import { describe, expect, mock, test } from "bun:test";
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
import { getBrutalRefineryPlacement, getBrutalStretchPlacement } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/baseStretchPlacement";
import { distributeBrutalMiners } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/minerDistribution";
import { isArmedEnemyStructure, updateEnemyIntel } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/enemyIntel";
import { chooseBrutalStrategicObjective, getMemoryAdjustedEnemyCounts } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/brutalAssaultBrain";
import { SuperWeaponSupport } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/superWeaponSupport";
import { AirStrikeMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/airStrikeMission";
import { shouldHoldTrickleAssault } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/brutalAssaultBrain";
import { getTechHeavyVehicleRequest } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/brutalEconomyBoost";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { BRUTAL_PARAMS } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/brutalParams";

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
});
