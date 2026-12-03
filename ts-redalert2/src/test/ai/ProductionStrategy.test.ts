import { describe, expect, mock, test } from "bun:test";
import { BuildStatus } from "@/game/gameobject/Building";
import { ProductionApi } from "@/game/api/ProductionApi";
import { Production } from "@/game/player/production/Production";
import { ProductionQueue } from "@/game/player/production/ProductionQueue";
import { BuildCat, FactoryType } from "@/game/rules/TechnoRules";
import { ProductionTrait } from "@/game/trait/ProductionTrait";
import { NotifyTick } from "@/game/trait/interface/NotifyTick";
import { QueueController, QUEUES } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/queueController";
import { QueueStatus, QueueType, ObjectType, MovementZone, Vector2 } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { DEFAULT_COMPOSITIONS } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/defaultStrategy";
import { selectAdaptiveComposition } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/adaptiveComposition";
import { GlobalThreat } from "../../game/ai/thirdpartbot/builtIn/bot/logic/threat/threat";
import type { UnitRequest } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import type { BrutalCampaignPlan } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/campaignPlan";
import { BasicBuilding } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/basicBuilding";
import { getEconomyBuildingPriority } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/economyPlan";
import { ResourceCollectionBuilding } from "../../game/ai/thirdpartbot/builtIn/bot/logic/building/resourceCollectionBuilding";
import { updateEnemyIntel } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/enemyIntel";

function productionScenario(credits = 100, difficulty?: "normal" | "brutal") {
    const available = new Map<number, any[]>();
    const queues = new Map(QUEUES.map(type => [type, { type, status: QueueStatus.Idle, items: [] as any[], size: 0 }]));
    const owned: any[] = [];
    const hostiles: any[] = [];
    let tick = 0, country = "Russians";
    const controller = new QueueController();
    const requests = new Map<string, UnitRequest>();
    const actions = {
        queueForProduction: mock(() => {}), unqueueFromProduction: mock(() => {}),
        pauseProduction: mock(() => {}), resumeProduction: mock(() => {}),
        placeBuilding: mock(() => {}),
    };
    const context = {
        difficulty,
        campaign: undefined as BrutalCampaignPlan | undefined,
        player: {
            name: "bot", actions,
            production: { getAvailableObjects: (type: number) => available.get(type) ?? [], getQueueData: (type: number) => queues.get(type)! },
        },
        game: {
            getPlayerData: () => ({ name: "bot", credits, country: { name: country } }), getCurrentTick: () => tick,
            getVisibleUnits: (_name: string, relation: string, predicate: (rules: any) => boolean) =>
                (relation === "enemy" ? hostiles : owned).filter(predicate).map((_, i) => i),
        },
    };
    function request(type: number, name: string, priority: number, cost: number, status = QueueStatus.Idle) {
        const rules = { name, cost, type: type === QueueType.Structures ? ObjectType.Building : ObjectType.Vehicle };
        available.set(type, [...available.get(type) ?? [], rules]);
        requests.set(name, { priority, specificLocation: null });
        queues.set(type, { type, status, items: status === QueueStatus.Idle ? [] : [{ rules: { ...rules }, quantity: 1 }], size: status === QueueStatus.Idle ? 0 : 1 });
        return rules;
    }
    return { available, queues, owned, hostiles, requests, actions, request, context,
        at(value: number) { tick = value; }, country(value: string) { country = value; },
        run: () => controller.onAiUpdate(context as any, null, requests, () => {}) };
}

function thirdAlliedMinerScenario(credits: number, difficulty: "normal" | "brutal" = "brutal", startDistance = 80, status = QueueStatus.Idle) {
    const s = productionScenario(credits, difficulty);
    s.country("Americans");
    s.at(5500);
    s.owned.push({ name: "GAREFN", refinery: true }, { name: "GAREFN", refinery: true },
        { name: "CMIN", harvester: true }, { name: "CMIN", harvester: true });
    for (let i = 0; i < 4; i++) s.owned.push({ name: "MTNK" });
    const startLocation = new Vector2();
    const getPlayerData = s.context.game.getPlayerData;
    Object.assign(s.context.game, {
        getPlayerData: () => ({ ...getPlayerData(), startLocation }),
        mapApi: { getStartingLocations: () => [startLocation, new Vector2(startDistance, 0)] },
        getVisibleUnits: (_: string, relation: string, predicate: (rules: any) => boolean) =>
            (relation === "enemy" ? s.hostiles : s.owned).flatMap((rules, id) => predicate(rules) ? [relation === "enemy" ? -id - 1 : id] : []),
        getUnitData: (id: number) => {
            const rules = id < 0 ? s.hostiles[-id - 1] : s.owned[id];
            return rules && { ...rules, rules, id, owner: id < 0 ? "enemy" : "bot", tile: { rx: 50, ry: 0 } };
        },
    });
    s.request(QueueType.Vehicles, "MTNK", 15, 800);
    Object.assign(s.request(QueueType.Vehicles, "CMIN", 0, 1500, status), { harvester: true });
    return s;
}

function replacementFactoryScenario(credits: number, airWeapon = true) {
    const s = thirdAlliedMinerScenario(credits);
    const owner = ["Americans"];
    const basic = { owner, techLevel: 1, buildTimeMultiplier: 1, isAvailableTo: () => true };
    const tank = { ...basic, name: "MTNK", type: ObjectType.Vehicle, cost: 700, naval: false, prerequisite: ["GAWEAP"] };
    const factory = { ...basic, name: "GAWEAP", type: ObjectType.Building, cost: 2000,
        prerequisite: ["GAREFN"], weaponsFactory: true, buildCat: BuildCat.Tech };
    const air = { ...basic, name: "JUMPJET", type: ObjectType.Infantry, cost: 600, prerequisite: ["AMRADR"], primary: "20mm" };
    const building = (name: string, type: FactoryType) => ({ name, factoryTrait: { type }, rules: { owner, naval: false } });
    const world = { credits, buildings: [building("GACNST", FactoryType.BuildingType), building("GAPILE", FactoryType.InfantryType),
        building("GAREFN", FactoryType.None), building("AMRADR", FactoryType.None)] };
    const rules = { general: { maximumQueuedObjects: 5, buildSpeed: 0.7, multipleFactory: 0.8 }, mpDialogSettings: { techLevel: 10 },
        buildingRules: new Map(), infantryRules: new Map(), vehicleRules: new Map([[tank.name, tank]]), aircraftRules: new Map() };
    const production = Production.factory(world, rules, {}, [tank, factory, air]);
    const trait = new ProductionTrait(rules, { value: false });
    const api = new ProductionApi(production);
    Object.assign(world, { production });
    const structures = production.getQueue(QueueType.Structures);
    structures.push(factory, 1, factory.cost);
    Object.assign(structures.getFirst()!, { creditsSpent: 1600, progress: 0.8 });
    production.incrementFactoryCount(FactoryType.BuildingType);
    production.incrementFactoryCount(FactoryType.InfantryType);
    Object.assign(s.context.player.production, {
        getAvailableObjects: (queue: QueueType) => api.getAvailableObjects(queue), getQueueData: (queue: QueueType) => api.getQueueData(queue),
    });
    const getPlayerData = s.context.game.getPlayerData;
    Object.assign(s.context.game, { getPlayerData: () => ({ ...getPlayerData(), credits: world.credits }), rulesApi: {
        vehicleRules: rules.vehicleRules,
        getWeapon: (name: string) => name === air.primary ? { damage: 25, projectile: "AA" } : undefined,
        getProjectile: () => ({ isAntiAir: airWeapon }),
    } });
    s.at(10000);
    s.context.campaign = { intent: "recover", reserveCredits: 0, incomePerTick: 0 };
    s.requests.set(air.name, { priority: 45, specificLocation: null });
    return { ...s, world, api, production, structures, air, readyReplacement: () => {
        structures.pop(factory, 1);
        world.buildings.push(building(factory.name, FactoryType.UnitType));
        s.owned.push(factory);
        production.incrementFactoryCount(FactoryType.UnitType);
    }, tickPayment: () => trait[NotifyTick.onTick]({ getCombatants: () => [world], events: { dispatch() {} } }) };
}

function operatingCashScenario(credits: number, incomePerTick = 1, secondFactory = BuildStatus.Ready) {
    const s = thirdAlliedMinerScenario(credits);
    for (const unit of s.owned.filter(unit => unit.refinery)) unit.buildStatus = BuildStatus.Ready;
    s.owned.push({ name: "GAWEAP", weaponsFactory: true, buildStatus: BuildStatus.Ready },
        { name: "GAWEAP", weaponsFactory: true, buildStatus: secondFactory }, { name: "CMIN", harvester: true });
    for (let i = 0; i < 3; i++) s.owned.push({ name: "MTNK" });
    s.at(9000);
    s.context.campaign = { intent: "press", reserveCredits: 800, incomePerTick };
    return s;
}

function sovietExpansionScenario(miners = 3, status = QueueStatus.Idle, visibleOre?: boolean) {
    const s = productionScenario(3679, "brutal");
    s.at(9000);
    const refinery = { name: "NAREFN", refinery: true, type: ObjectType.Building, cost: 2000 };
    s.owned.push(refinery, refinery, { name: "NAWEAP", weaponsFactory: true }, { name: "NAWEAP", weaponsFactory: true });
    for (let i = 0; i < miners; i++) s.owned.push({ name: "HARV", harvester: true });
    for (let i = 0; i < 6; i++) s.owned.push({ name: "HTNK" });
    const getPlayerData = s.context.game.getPlayerData;
    const ore = Array.from({ length: 12 }, (_, i) => ({ tile: { rx: 62 + i % 4, ry: 1 + Math.floor(i / 4) }, ore: 10, gems: 0 }));
    const visibleTiles = new Set(ore.map(({ tile }) => `${tile.rx},${tile.ry}`));
    const game = Object.assign(s.context.game, {
        getPlayerData: () => ({ ...getPlayerData(), startLocation: new Vector2() }),
        mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }),
            ...(visibleOre === undefined ? {} : { getAllTilesResourceData: () => visibleOre ? ore : [] }),
            isVisibleTile: (tile: { rx: number; ry: number }) => visibleOre === true && visibleTiles.has(`${tile.rx},${tile.ry}`) },
        getVisibleUnits: (_: string, relation: string, predicate = (_rules: any) => true) =>
            (relation === "enemy" ? s.hostiles : s.owned).flatMap((rules, id) => predicate(rules) ? [relation === "enemy" ? -id - 1 : id] : []),
        getUnitData: (id: number) => {
            const rules = id < 0 ? s.hostiles[-id - 1] : s.owned[id];
            return rules && { ...rules, rules, id, owner: id < 0 ? "enemy" : "bot", tile: { rx: 60, ry: id } };
        },
    });
    s.request(QueueType.Vehicles, "HTNK", 15, 900);
    Object.assign(s.request(QueueType.Vehicles, "HARV", 0, 1400, status), { harvester: true });
    return { ...s, game, refineryPriority: (committed = false) => getEconomyBuildingPriority(game as any, game.getPlayerData() as any, refinery as any, committed) };
}

function secondAlliedFactoryScenario(credits: number, difficulty: "normal" | "brutal" = "brutal", status = QueueStatus.Idle) {
    const s = thirdAlliedMinerScenario(credits, difficulty);
    s.at(7200);
    for (const refinery of s.owned.filter(rules => rules.refinery)) refinery.buildStatus = BuildStatus.Ready;
    s.owned.push({ name: "CMIN", harvester: true }, { name: "MTNK" }, { name: "E1" }, { name: "GAWEAP" });
    s.request(QueueType.Structures, "GAWEAP", 35, 2000, status);
    Object.assign(s.request(QueueType.Infantry, "E1", 0, 200), { type: ObjectType.Infantry });
    return s;
}

function knownCampaignFactories(s: ReturnType<typeof thirdAlliedMinerScenario>, count: number) {
    for (let i = 0; i < count; i++) s.owned.push({ name: "GAWEAP", weaponsFactory: true, buildStatus: BuildStatus.Ready });
    const game = s.context.game as any;
    const previousGetUnitData = game.getUnitData;
    Object.assign(game, {
        getGeneralRules: () => ({ buildSpeed: 0.7, multipleFactory: 0.8 }),
        getBaseTickRate: () => 15,
        getUnitData(id: number) {
            const unit = previousGetUnitData(id);
            return unit?.rules.weaponsFactory ? { ...unit, tile: { rx: 0, ry: 0 }, foundation: { width: 5, height: 3 } } : unit;
        },
    });
    for (const rule of s.available.get(QueueType.Vehicles) ?? []) Object.assign(rule, { buildTimeMultiplier: 1, speed: 7 });
    const head = s.queues.get(QueueType.Vehicles)!.items[0];
    if (head) head.rules.buildTimeMultiplier = 1;
}

const homeFactoryExit = new Vector2(5, 1);

function gridBeforeSecondFactory(credits: number, country = "Russians") {
    const s = productionScenario(credits, "brutal");
    s.country(country);
    s.at(4608);
    const soviet = country === "Russians";
    const factoryName = soviet ? "NAWEAP" : "GAWEAP";
    const plantName = soviet ? "NAPOWR" : "GAPOWR";
    const yard = { name: soviet ? "NACNST" : "GACNST", type: ObjectType.Building, constructionYard: true, baseNormal: true };
    s.owned.push(yard, { name: factoryName, type: ObjectType.Building, weaponsFactory: true });
    const power = { total: soviet ? 150 : 200, drain: 135, isLowPower: false };
    const getPlayerData = s.context.game.getPlayerData;
    const getBuilding = (id: number) => ({ rules: s.owned[id], tile: { rx: 0, ry: 0 }, foundation: { width: 3, height: 3 } });
    const plant = Object.assign(s.request(QueueType.Structures, plantName, 0, soviet ? 600 : 800), { power: power.total, adjacent: 14 });
    const factory = Object.assign(s.request(QueueType.Structures, factoryName, 55, 2000), { power: -25, weaponsFactory: true });
    const placement = { permitted: true, checks: 0 };
    Object.assign(s.context.game, {
        getPlayerData: () => ({ ...getPlayerData(), power, startLocation: new Vector2() }),
        getGameObjectData: getBuilding, getUnitData: getBuilding,
        getBuildingPlacementData: () => ({ foundation: { width: 2, height: 2 } }),
        mapApi: { getAllTilesResourceData: () => [], getTilesInRect: () => [{ id: "6,0", rx: 6, ry: 0 }] },
        canPlaceBuilding: (_player: string, name: string) => {
            if (name === plantName) placement.checks++;
            return (placement.permitted && name === plantName) || name === "TESLA";
        },
    });
    s.context.campaign = { intent: "develop", development: "factory", reserveCredits: soviet ? 900 : 700, incomePerTick: 0 };
    return { ...s, factory, plant, power, placement };
}

describe("campaign power investment", () => {
    test("the Allied 200–135 grid can add a factory without buying redundant power", () => {
        const s = gridBeforeSecondFactory(4200, "Americans");
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Structures, s.factory.name, ObjectType.Building, 1]]);
        expect(s.placement.checks).toBe(0);
    });

    test("the Soviet 150–135 grid funds capacity ahead of a jointly affordable factory", () => {
        const s = gridBeforeSecondFactory(3500);
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Structures, s.plant.name, ObjectType.Building, 1]]);

        const queue = s.queues.get(QueueType.Structures)!;
        queue.status = QueueStatus.Active;
        queue.items = [{ rules: s.plant, quantity: 1 }];
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledTimes(1);
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();

        queue.status = QueueStatus.Idle;
        queue.items = [];
        s.power.total = 300;
        s.run();
        expect(s.actions.queueForProduction.mock.calls[1]).toEqual([QueueType.Structures, s.factory.name, ObjectType.Building, 1]);
    });

    test("unfunded demand, missing joint funds or illegal placement never lock the structure queue", () => {
        const denied = gridBeforeSecondFactory(2899);
        denied.run();
        expect(denied.actions.queueForProduction).not.toHaveBeenCalled();

        const withoutExtraFunding = gridBeforeSecondFactory(3499);
        withoutExtraFunding.run();
        expect(withoutExtraFunding.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Structures, withoutExtraFunding.factory.name, ObjectType.Building, 1);

        const blocked = gridBeforeSecondFactory(3500);
        blocked.placement.permitted = false;
        blocked.run();
        expect(blocked.placement.checks).toBeGreaterThan(0);
        expect(blocked.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Structures, blocked.factory.name, ObjectType.Building, 1);
    });

    test("a newly approved optional defense waits for affordable generation to be placed", () => {
        const s = gridBeforeSecondFactory(3000);
        s.context.campaign = { intent: "press", reserveCredits: 900, incomePerTick: 0 };
        const defense = s.request(QueueType.Armory, "TESLA", 55, 1500);
        Object.assign(defense, { type: ObjectType.Building, power: -75, adjacent: 14 });
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Structures, s.plant.name, ObjectType.Building, 1]]);

        const queue = s.queues.get(QueueType.Structures)!;
        queue.status = QueueStatus.Active;
        queue.items = [{ rules: s.plant, quantity: 1, creditsEach: 600, creditsSpent: 200 }];
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledTimes(1);

        queue.status = QueueStatus.Ready;
        s.run();
        expect(s.actions.placeBuilding).toHaveBeenCalledWith(s.plant.name, 6, 0);
        expect(s.actions.queueForProduction).toHaveBeenCalledTimes(1);

        queue.status = QueueStatus.Idle;
        queue.items = [];
        s.power.total = 300;
        s.run();
        expect(s.actions.queueForProduction.mock.calls[1]).toEqual([QueueType.Armory, defense.name, ObjectType.Building, 1]);
    });

    test("an already paid powered defense can finish and place without waiting for a power plant", () => {
        const s = gridBeforeSecondFactory(2600);
        s.context.campaign = { intent: "press", reserveCredits: 900, incomePerTick: 0 };
        const defense = s.request(QueueType.Armory, "TESLA", 55, 1500, QueueStatus.Active);
        Object.assign(defense, { type: ObjectType.Building, power: -75, adjacent: 14 });
        const queue = s.queues.get(QueueType.Armory)!;
        queue.items = [{ rules: defense, quantity: 1, creditsEach: 1500, creditsSpent: 400 }];
        s.run();
        expect(s.actions.queueForProduction).not.toHaveBeenCalled();
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();

        queue.status = QueueStatus.Ready;
        s.run();
        expect(s.actions.placeBuilding).toHaveBeenCalledWith(defense.name, 6, 0);
    });

    test("placement failure and observed local threats release an optional defense from the power prerequisite", () => {
        const s = gridBeforeSecondFactory(3000);
        s.context.campaign = { intent: "press", reserveCredits: 900, incomePerTick: 0 };
        const defense = s.request(QueueType.Armory, "TESLA", 55, 1500);
        Object.assign(defense, { type: ObjectType.Building, power: -75, adjacent: 14 });
        const queue = s.queues.get(QueueType.Structures)!;
        queue.status = QueueStatus.Ready;
        queue.items = [{ rules: s.plant, quantity: 1 }];
        s.placement.permitted = false;
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Armory, defense.name, ObjectType.Building, 1);

        s.placement.permitted = true;
        s.actions.queueForProduction.mockClear();
        s.context.campaign = { ...s.context.campaign, homeThreat: {
            asset: new Vector2(), position: new Vector2(10, 0), eta: 60, ground: 1, air: 0,
        } };
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Armory, defense.name, ObjectType.Building, 1);
    });
});

describe("campaign production commitments", () => {
    test("holds only new discretionary units against working cash after paid commitments", () => {
        const s = operatingCashScenario(2200);
        Object.assign(s.request(QueueType.Infantry, "JUMPJET", 70, 600, QueueStatus.Active), { type: ObjectType.Infantry });
        const active = s.queues.get(QueueType.Infantry)!.items[0];
        Object.assign(active, { creditsEach: 600, creditsSpent: 200 });
        active.rules.type = ObjectType.Infantry;
        s.run();
        // Budget brain (v8 measured config): unpaid development does not start from the vehicle queue.
        expect(s.actions.queueForProduction).not.toHaveBeenCalled();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();

        active.creditsSpent = 250;
        s.at(9024);
        s.run();
        // Budget brain (v8 measured config): with cash short, the armor line keeps funding.
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
    });

    test("needs ready production and observed receipts before holding the tank line", () => {
        for (const s of [operatingCashScenario(1500, 0), operatingCashScenario(1500, 1, BuildStatus.BuildUp)]) {
            s.run();
            // Budget brain (military-first): with credits below the liquidity reserve, armor keeps the line funded.
            expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
        }
    });

    test("holds an unfunded miner's fallback tank while admitting an observed air response", () => {
        const s = operatingCashScenario(1500);
        s.context.campaign = { ...s.context.campaign!, intent: "develop", development: "miner" };
        s.run();
        // Budget brain (military-first): below the liquidity reserve even classified development waits for cash.
        expect(s.actions.queueForProduction).not.toHaveBeenCalled();

        const threatened = operatingCashScenario(1500);
        threatened.request(QueueType.Vehicles, "FV", 20, 600);
        threatened.hostiles.push({ name: "ZEP", type: ObjectType.Aircraft, isSelectableCombatant: true });
        threatened.run();
        expect(threatened.actions.queueForProduction.mock.calls).toEqual([[QueueType.Vehicles, "FV", ObjectType.Vehicle, 1]]);
    });

    test("the selected miner and scheduler share the guarded forecast and authoritative unpaid costs", () => {
        const run = (developmentForecastTicks?: number, competingCost = 0, intent: "develop" | "defend" = "develop") => {
            const s = thirdAlliedMinerScenario(1800);
            const options = s.available.get(QueueType.Vehicles)!;
            options.find(unit => unit.name === "MTNK").cost = 700;
            options.find(unit => unit.name === "CMIN").cost = 1400;
            if (competingCost > 0) s.request(QueueType.Structures, "GAPOWR", 50, competingCost, QueueStatus.Active);
            s.context.campaign = { intent, development: "miner", reserveCredits: 700, incomePerTick: 0.5, developmentForecastTicks };
            s.run();
            return s.actions.queueForProduction.mock.calls;
        };
        expect(run()).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
        expect(run(864)).toEqual([[QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1]]);
        expect(run(864, 200)).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
        expect(run(864, 0, "defend")).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
    });

    test("restores ground production instead of starting an optional second factory during recovery", () => {
        const s = secondAlliedFactoryScenario(3500);
        Object.assign(s.available.get(QueueType.Structures)![0], { weaponsFactory: true });
        s.context.campaign = { intent: "recover", development: "factory", reserveCredits: 800, incomePerTick: 0 };
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1);
        expect(s.actions.queueForProduction).not.toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
    });

    test("an unplaced replacement factory hides the tank option but still reserves the first tank", () => {
        const s = replacementFactoryScenario(1699);
        expect(s.api.getAvailableObjects(QueueType.Vehicles)).toEqual([]);
        expect(s.api.getAvailableObjects(QueueType.Infantry)).toEqual([s.air]);
        s.run();
        expect(s.actions.queueForProduction).not.toHaveBeenCalled();
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();

        s.world.credits++;
        s.at(10024);
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Infantry, "JUMPJET", ObjectType.Infantry, 1]]);
    });

    test("keeps the paid support hold through replacement and lets the first tank spend", () => {
        const s = replacementFactoryScenario(750);
        const infantry = s.production.getQueue(QueueType.Infantry);
        infantry.push(s.air, 1, s.air.cost);
        Object.assign(infantry.getFirst()!, { creditsSpent: 500, progress: 500 / 600 });
        s.run();
        expect(s.actions.pauseProduction.mock.calls).toEqual([[QueueType.Infantry]]);
        infantry.status = QueueStatus.OnHold;
        s.tickPayment();
        expect(s.structures.getFirst()!.creditsSpent).toBeGreaterThan(1600);
        expect(infantry.getFirst()!.creditsSpent).toBe(500);

        s.requests.delete(s.air.name);
        s.at(10024);
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(s.actions.resumeProduction).not.toHaveBeenCalled();

        s.readyReplacement();
        s.at(10048);
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
        expect(s.actions.resumeProduction).not.toHaveBeenCalled();

        const vehicles = s.production.getQueue(QueueType.Vehicles);
        const [tank] = s.api.getAvailableObjects(QueueType.Vehicles);
        vehicles.push(tank, 1, tank.cost);
        s.tickPayment();
        expect(vehicles.getFirst()!.creditsSpent).toBeGreaterThan(0);
        expect(infantry.getFirst()!.creditsSpent).toBe(500);

        s.world.credits = 1500;
        s.at(10072);
        s.run();
        expect(s.actions.resumeProduction.mock.calls).toEqual([[QueueType.Infantry]]);
    });

    test("credible air contact keeps compatible infantry defense available during factory recovery", () => {
        const threat = { asset: new Vector2(), position: new Vector2(6, 0), ground: 0, air: 1 };
        const s = replacementFactoryScenario(500);
        s.context.campaign = { ...s.context.campaign!, homeThreat: { ...threat, eta: 90 } };
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Infantry, "JUMPJET", ObjectType.Infantry, 1]]);

        const incompatible = replacementFactoryScenario(500, false);
        incompatible.context.campaign = s.context.campaign;
        incompatible.run();
        expect(incompatible.actions.queueForProduction).not.toHaveBeenCalled();

        const distant = replacementFactoryScenario(500);
        distant.context.campaign = { ...s.context.campaign, homeThreat: { ...threat, eta: 300 } };
        distant.run();
        expect(distant.actions.queueForProduction).not.toHaveBeenCalled();

        const paid = replacementFactoryScenario(500);
        const infantry = paid.production.getQueue(QueueType.Infantry);
        infantry.push(paid.air, 1, paid.air.cost);
        infantry.getFirst()!.creditsSpent = 500;
        paid.run();
        expect(paid.actions.pauseProduction.mock.calls).toEqual([[QueueType.Infantry]]);
        infantry.status = QueueStatus.OnHold;
        paid.requests.delete(paid.air.name);
        paid.at(10024);
        paid.context.campaign = s.context.campaign;
        paid.run();
        expect(paid.actions.resumeProduction.mock.calls).toEqual([[QueueType.Infantry]]);
        expect(paid.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("a selected miner must leave a funded tank reserve", () => {
        const run = (cash: number) => {
            const s = thirdAlliedMinerScenario(cash);
            s.context.campaign = { intent: "develop", development: "miner", reserveCredits: 400, incomePerTick: 0 };
            s.run();
            return s.actions.queueForProduction.mock.calls;
        };
        expect(run(2299)).toEqual([[QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1]]);
        expect(run(2300)).toEqual([[QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1]]);
    });

    test("finishes the committed miner across ordinary priority changes and switches for imminent ground defense", () => {
        const s = thirdAlliedMinerScenario(200, "brutal", 80, QueueStatus.Active);
        s.owned.splice(4);
        knownCampaignFactories(s, 2);
        const item = s.queues.get(QueueType.Vehicles)!.items[0];
        Object.assign(item, { creditsEach: 1500, creditsSpent: 860 });
        item.rules.harvester = true;
        s.context.campaign = { intent: "develop", reserveCredits: 400, incomePerTick: 1 };
        s.run();
        const threat = { asset: homeFactoryExit, position: new Vector2(12, 0), eta: 280, ground: 3, air: 0 };
        s.context.campaign = { intent: "defend", homeThreat: threat, reserveCredits: 800, incomePerTick: 1 };
        s.at(5600);
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();

        s.context.campaign = { ...s.context.campaign, homeThreat: { ...threat, eta: 40 } };
        s.at(5700);
        s.run();
        expect(s.actions.unqueueFromProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);
    });

    test("does not cancel a nearly paid miner for a counter that misses the contact deadline", () => {
        const s = thirdAlliedMinerScenario(2400, "brutal", 80, QueueStatus.Active);
        s.request(QueueType.Vehicles, "FV", 20, 600);
        const tank = s.available.get(QueueType.Vehicles)!.find(rule => rule.name === "MTNK");
        const miner = s.available.get(QueueType.Vehicles)!.find(rule => rule.name === "CMIN");
        s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active, size: 1,
            items: [{ rules: miner, quantity: 1, creditsEach: 1500, creditsSpent: 1485 }] });
        knownCampaignFactories(s, 2);
        s.context.campaign = { intent: "defend", reserveCredits: tank.cost, incomePerTick: 0,
            homeThreat: { asset: homeFactoryExit, position: new Vector2(10, 1), eta: 170, ground: 0, air: 1 } };
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("switches for a funded counter that can meet the deadline, preserving a ground tank against mixed pressure", () => {
        const s = thirdAlliedMinerScenario(2400, "brutal", 80, QueueStatus.Active);
        s.request(QueueType.Vehicles, "FV", 20, 600);
        const [tank, miner] = s.available.get(QueueType.Vehicles)!;
        const item = { rules: miner, quantity: 1, creditsEach: 1500, creditsSpent: 200 };
        s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active, size: 1, items: [item] });
        knownCampaignFactories(s, 5);
        const threat = { asset: homeFactoryExit, position: new Vector2(10, 1), eta: 170, ground: 0, air: 1 };
        s.context.campaign = { intent: "defend", reserveCredits: 800, incomePerTick: 0, homeThreat: threat };
        s.run();
        expect(s.actions.unqueueFromProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);

        s.actions.unqueueFromProduction.mockClear();
        Object.assign(item, { rules: tank, creditsEach: 800 });
        s.context.campaign = { ...s.context.campaign, homeThreat: { ...threat, ground: 3 } };
        s.at(5600);
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("preserves commitments with unknown payment or insufficient funds after the refund", () => {
        const s = thirdAlliedMinerScenario(100, "brutal", 80, QueueStatus.Active);
        s.request(QueueType.Vehicles, "FV", 20, 600);
        const miner = s.available.get(QueueType.Vehicles)!.find(rule => rule.name === "CMIN");
        s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active, size: 1,
            items: [{ rules: miner, quantity: 1 }] });
        knownCampaignFactories(s, 5);
        s.context.campaign = { intent: "defend", reserveCredits: 800, incomePerTick: 0,
            homeThreat: { asset: homeFactoryExit, position: new Vector2(10, 1), eta: 170, ground: 0, air: 1 } };
        s.run();
        Object.assign(s.queues.get(QueueType.Vehicles)!.items[0], { creditsEach: 1500, creditsSpent: 200 });
        s.at(5600);
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("dequeues an income-trickled tank head so a broken mining line can be replaced", () => {
        const s = sovietExpansionScenario(1);
        const tank = s.available.get(QueueType.Vehicles)!.find(rule => rule.name === "HTNK");
        s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active, size: 1,
            items: [{ rules: tank, quantity: 1, creditsEach: 900, creditsSpent: 300 }] });
        s.context.campaign = { intent: "press", reserveCredits: 800, incomePerTick: 1 };
        s.run();
        expect(s.actions.unqueueFromProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTNK", ObjectType.Vehicle, 1);
    });

    test("never dequeues a tank head for a miner while the mining line is whole", () => {
        const s = sovietExpansionScenario(3);
        const tank = s.available.get(QueueType.Vehicles)!.find(rule => rule.name === "HTNK");
        s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active, size: 1,
            items: [{ rules: tank, quantity: 1, creditsEach: 900, creditsSpent: 300 }] });
        s.context.campaign = { intent: "press", reserveCredits: 800, incomePerTick: 1 };
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("retains a paid miner when its ordinary production request disappears", () => {
        const s = thirdAlliedMinerScenario(1200, "brutal", 80, QueueStatus.Active);
        const item = s.queues.get(QueueType.Vehicles)!.items[0];
        Object.assign(item, { creditsEach: 1500, creditsSpent: 900 });
        item.rules.harvester = true;
        s.owned.splice(4);
        s.available.set(QueueType.Vehicles, s.available.get(QueueType.Vehicles)!.filter(rules => rules.name !== "CMIN"));
        s.requests.delete("CMIN");
        s.context.campaign = { intent: "develop", development: "miner", reserveCredits: 800, incomePerTick: 1 };
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();
    });

    test("streams a missing air response despite an active economic commitment", () => {
        const s = thirdAlliedMinerScenario(200);
        s.owned.splice(0, 2);
        s.request(QueueType.Vehicles, "FV", 20, 600);
        s.request(QueueType.Structures, "GAREFN", 50, 2000, QueueStatus.Active);
        s.queues.get(QueueType.Structures)!.items[0].rules.refinery = true;
        s.context.campaign = { intent: "defend", reserveCredits: 800, incomePerTick: 0,
            homeThreat: { asset: new Vector2(), position: new Vector2(6, 0), eta: 40, ground: 0, air: 1 } };
        s.run();
        expect(s.actions.queueForProduction.mock.calls).toEqual([[QueueType.Vehicles, "FV", ObjectType.Vehicle, 1]]);
        expect(s.actions.pauseProduction).not.toHaveBeenCalled();
    });

    test("lets an active defender spend trickle income ahead of an optional lab and resumes the lab once secure", () => {
        const s = thirdAlliedMinerScenario(0);
        const lab = Object.assign(s.request(QueueType.Structures, "GATECH", 40, 2000), { buildTimeMultiplier: 1 });
        const flak = Object.assign(s.request(QueueType.Vehicles, "FV", 40, 600), { buildTimeMultiplier: 1 });
        const structures = new ProductionQueue(QueueType.Structures, 1, 1);
        const vehicles = new ProductionQueue(QueueType.Vehicles, 1, 1);
        structures.push(lab, 1, lab.cost);
        vehicles.push(flak, 1, flak.cost);
        const realQueues = [structures, vehicles];
        const realProduction = {
            buildSpeedModifier: 1, getQueue: (type: QueueType) => realQueues.find(queue => queue.type === type),
            getAllQueues: () => realQueues, getFactoryTypeForQueueType: () => 1, getFactoryCount: () => 1,
        };
        const mergedRules = { general: { buildSpeed: 0.7, multipleFactory: 0.8 }, buildingRules: new Map(),
            infantryRules: new Map(), vehicleRules: new Map(), aircraftRules: new Map() };
        const trait = new ProductionTrait(mergedRules, { value: false });
        const player = { credits: 0, production: realProduction };
        const tickPayments = () => {
            for (let i = 0; i < 6; i++) {
                player.credits++;
                trait[NotifyTick.onTick]({ getCombatants: () => [player], events: { dispatch() {} } });
            }
        };
        tickPayments();
        expect(structures.getFirst()!.creditsSpent).toBe(6);
        expect(vehicles.getFirst()!.creditsSpent).toBe(0);

        const productionApi = new ProductionApi(realProduction);
        Object.assign(s.context.player.production, { getQueueData: (type: QueueType) =>
            realProduction.getQueue(type) ? productionApi.getQueueData(type) : s.queues.get(type)! });
        s.context.campaign = { intent: "defend", reserveCredits: 800, incomePerTick: 1,
            homeThreat: { asset: homeFactoryExit, position: new Vector2(10, 1), eta: 40, ground: 0, air: 1 } };
        s.run();
        expect(s.actions.pauseProduction.mock.calls).toEqual([[QueueType.Structures]]);
        structures.status = QueueStatus.OnHold;
        tickPayments();
        expect(structures.getFirst()!.creditsSpent).toBe(6);
        expect(vehicles.getFirst()!.creditsSpent).toBe(6);
        s.at(5600);
        s.run();
        expect(s.actions.resumeProduction).not.toHaveBeenCalled();

        const getPlayerData = s.context.game.getPlayerData;
        s.context.game.getPlayerData = () => ({ ...getPlayerData(), credits: 3500 });
        s.context.campaign = { intent: "develop", development: "tech", reserveCredits: 400, incomePerTick: 1 };
        s.at(5700);
        s.run();
        expect(s.actions.resumeProduction).toHaveBeenCalledWith(QueueType.Structures);
    });

    test("uses paid remaining cost once across factory and infantry admission, with a full-face fallback", () => {
        const setup = (cash: number, creditsSpent?: number) => {
            const s = secondAlliedFactoryScenario(cash);
            Object.assign(s.available.get(QueueType.Structures)![0], { weaponsFactory: true });
            const tank = s.available.get(QueueType.Vehicles)!.find(rule => rule.name === "MTNK");
            const paid = creditsSpent === undefined ? {} : { creditsEach: 800, creditsSpent };
            s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active, size: 1,
                items: [{ rules: tank, quantity: 1, ...paid }] });
            s.context.campaign = { intent: "develop", development: "factory", reserveCredits: 400, incomePerTick: 0 };
            s.run();
            return s.actions.queueForProduction;
        };
        const justFactory = setup(3000, 700);
        expect(justFactory).toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
        expect(justFactory).not.toHaveBeenCalledWith(QueueType.Infantry, "E1", ObjectType.Infantry, 1);
        const sufficient = setup(3100, 700);
        expect(sufficient).toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
        expect(sufficient).toHaveBeenCalledWith(QueueType.Infantry, "E1", ObjectType.Infantry, 1);
        const unknown = setup(3100);
        expect(unknown).not.toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
    });
});

describe("AI production economy", () => {
    test("a captured oil derrick alone does not trigger the Soviet passive expansion", () => {
        const s = sovietExpansionScenario();
        s.hostiles.push({ name: "CAOILD", type: ObjectType.Building, capturable: true, produceCashAmount: 20 });
        s.run();
        // Budget brain feeds the unfed second factory line with its next miner before spare armor.
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HARV", ObjectType.Vehicle, 1);
        expect(s.refineryPriority()).toBe(0);
    });

    test.each([
        { name: "GACNST", constructionYard: true },
        { name: "NAPOWR", power: 150 },
        { name: "GAPILE" },
    ])("an observed $name still admits passive expansion in the absence of threats", (building) => {
        const s = sovietExpansionScenario(3, QueueStatus.Idle, true);
        s.hostiles.push({ ...building, type: ObjectType.Building });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HARV", ObjectType.Vehicle, 1);
        expect(s.refineryPriority()).toBeGreaterThan(0);
    });

    test("a confirmed passive base does not justify another paid miner with no visible ore", () => {
        const s = sovietExpansionScenario(3, QueueStatus.Idle, false);
        s.hostiles.push({ name: "GACNST", constructionYard: true, type: ObjectType.Building });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTNK", ObjectType.Vehicle, 1);
    });

    test("visible and remembered armed defenses block the passive expansion", () => {
        const s = sovietExpansionScenario();
        s.hostiles.push({ name: "GACNST", type: ObjectType.Building, constructionYard: true });
        s.hostiles.push({ name: "GAPILL", type: ObjectType.Building, primary: "Vulcan" });
        updateEnemyIntel(s.game as any, "bot");
        expect(s.refineryPriority()).toBe(0);
        s.hostiles.pop();
        s.at(9006);
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTNK", ObjectType.Vehicle, 1);
        expect(s.refineryPriority()).toBe(0);
    });

    test("ambiguous enemy infrastructure leaves recovery and committed vehicles alone", () => {
        const recovery = sovietExpansionScenario(0);
        const committed = sovietExpansionScenario(3, QueueStatus.Active);
        for (const s of [recovery, committed]) {
            s.hostiles.push({ name: "CAOILD", type: ObjectType.Building, capturable: true, produceCashAmount: 20 });
            s.run();
        }
        expect(recovery.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HARV", ObjectType.Vehicle, 1);
        expect(committed.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(committed.actions.pauseProduction).not.toHaveBeenCalled();
        expect(committed.refineryPriority(true)).toBeGreaterThan(0);
    });

    test("a second Allied factory can start with low credits and one GI", () => {
        const s = secondAlliedFactoryScenario(113);
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1);
        expect(s.actions.queueForProduction).not.toHaveBeenCalledWith(QueueType.Infantry, "E1", ObjectType.Infantry, 1);
    });

    test("a funded GI request still competes for the ordinary opening budget", () => {
        const s = secondAlliedFactoryScenario(500);
        s.run();
        expect(s.actions.queueForProduction).not.toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1);
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Infantry, "E1", ObjectType.Infantry, 1);
    });

    test("a committed second factory continues running", () => {
        const s = secondAlliedFactoryScenario(113, "brutal", QueueStatus.Active);
        s.run();
        expect(s.actions.pauseProduction).not.toHaveBeenCalledWith(QueueType.Structures);
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("factory admission follows the usual structure budget across opening conditions", () => {
        const funded = secondAlliedFactoryScenario(2000);
        const late = secondAlliedFactoryScenario(113);
        late.at(10000);
        const first = secondAlliedFactoryScenario(113);
        first.owned.pop();
        const supported = secondAlliedFactoryScenario(113);
        supported.owned.push({ name: "E1" }, { name: "E1" });
        const missingRefinery = secondAlliedFactoryScenario(113);
        missingRefinery.owned[0].buildStatus = BuildStatus.BuildUp;
        const noBarracks = secondAlliedFactoryScenario(113);
        noBarracks.available.delete(QueueType.Infantry);
        const passive = secondAlliedFactoryScenario(900);
        passive.hostiles.push({ name: "NACNST", type: ObjectType.Building, constructionYard: true });
        const soviet = secondAlliedFactoryScenario(113);
        soviet.country("Russians");
        const normal = secondAlliedFactoryScenario(113, "normal");
        for (const s of [funded, late, first, supported, missingRefinery, noBarracks, passive, soviet, normal]) {
            s.run();
            expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Structures, "GAWEAP", ObjectType.Building, 1);
        }
    });

    test("a nearby Allied opening funds its fifth Grizzly before an unfunded third miner", () => {
        const short = thirdAlliedMinerScenario(2299);
        short.run();
        expect(short.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1);
        const funded = thirdAlliedMinerScenario(2300);
        funded.run();
        expect(funded.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);
    });

    test("the third-miner admission check leaves committed and recovery miners alone", () => {
        const committed = thirdAlliedMinerScenario(91, "brutal", 80, QueueStatus.Active);
        committed.run();
        expect(committed.actions.queueForProduction).not.toHaveBeenCalled();
        expect(committed.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(committed.actions.pauseProduction).not.toHaveBeenCalled();
        const recovery = thirdAlliedMinerScenario(91);
        recovery.owned.splice(2, 2);
        recovery.run();
        expect(recovery.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);
        const unavailableMiner = thirdAlliedMinerScenario(91);
        unavailableMiner.owned[2].isWarpedOut = true;
        unavailableMiner.run();
        expect(unavailableMiner.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);
    });

    test("farther air openings, confirmed passive opponents, Soviets and Normal retain third-miner admission", () => {
        const far = thirdAlliedMinerScenario(91, "brutal", 100);
        const passive = thirdAlliedMinerScenario(91);
        passive.hostiles.push({ name: "NACNST", type: ObjectType.Building, constructionYard: true });
        const soviet = thirdAlliedMinerScenario(91);
        soviet.country("Russians");
        const normal = thirdAlliedMinerScenario(91, "normal");
        for (const scenario of [far, passive, soviet, normal]) {
            scenario.run();
            expect(scenario.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);
        }
    });

    test.each(["normal", "brutal"] as const)("%s responds to visible air with funded flak only in brutal", difficulty => {
        const s = productionScenario(2000, difficulty);
        s.owned.push({ refinery: true }, { refinery: true }, { harvester: true }, { harvester: true });
        for (let i = 0; i < 8; i++) s.hostiles.push({ name: "JUMPJET", type: ObjectType.Infantry,
            movementZone: MovementZone.Fly, isSelectableCombatant: true });
        Object.assign(s.request(QueueType.Vehicles, "HARV", 15, 1400), { harvester: true });
        s.request(QueueType.Vehicles, "HTK", 0, 500);
        s.run();
        if (difficulty === "brutal") expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTK", ObjectType.Vehicle, 1);
        else expect(s.actions.queueForProduction).not.toHaveBeenCalledWith(QueueType.Vehicles, "HTK", ObjectType.Vehicle, 1);
    });
    test("air response remembers a recent sighting but stops at its bounded counter target", () => {
        const s = productionScenario(2000, "brutal");
        s.request(QueueType.Vehicles, "HTK", 0, 500);
        for (let i = 0; i < 8; i++) s.hostiles.push({ name: "JUMPJET", type: ObjectType.Infantry,
            movementZone: MovementZone.Fly, isSelectableCombatant: true });
        s.run(); s.actions.queueForProduction.mockClear();
        s.hostiles.length = 0; s.at(60); s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTK", ObjectType.Vehicle, 1);
        s.actions.queueForProduction.mockClear();
        for (let i = 0; i < 4; i++) s.owned.push({ name: "HTK" });
        s.at(120); s.run(); expect(s.actions.queueForProduction).not.toHaveBeenCalled();
        s.owned.length = 0; s.at(601); s.run(); expect(s.actions.queueForProduction).not.toHaveBeenCalled();
    });
    test("the Soviet emergency policy does not change an allied bot with a captured flak factory", () => {
        const s = productionScenario(2000, "brutal"); s.country("Americans");
        s.request(QueueType.Vehicles, "HTK", 0, 500);
        s.hostiles.push({ name: "JUMPJET", type: ObjectType.Infantry, movementZone: MovementZone.Fly, isSelectableCombatant: true });
        s.run(); expect(s.actions.queueForProduction).not.toHaveBeenCalled();
    });
    test("air response waits for the real flak prerequisite before starting its paid queue", () => {
        const s = productionScenario(2000, "brutal");
        s.hostiles.push({ name: "JUMPJET", type: ObjectType.Infantry, movementZone: MovementZone.Fly, isSelectableCombatant: true });
        s.run(); expect(s.actions.queueForProduction).not.toHaveBeenCalled();
        s.hostiles.length = 0; s.at(30); s.request(QueueType.Vehicles, "HTK", 0, 500); s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTK", ObjectType.Vehicle, 1);
    });
    test.each(["normal", "brutal"] as const)("%s keeps the restored C18 conscript cap explicit", difficulty => {
        const s = productionScenario(2000, difficulty);
        for (let i = 0; i < 32; i++) s.owned.push({ name: "E2" });
        s.request(QueueType.Infantry, "E2", 20, 100);
        s.run();
        if (difficulty === "brutal") expect(s.actions.queueForProduction).not.toHaveBeenCalled();
        else expect(s.actions.queueForProduction).toHaveBeenCalledTimes(1);
    });
    test.each(["normal", "brutal"] as const)("%s enforces specialist limits only for the brutal profile", difficulty => {
        const s = productionScenario(2000, difficulty);
        s.owned.push({ name: "DESO" }, { name: "DESO" });
        s.request(QueueType.Infantry, "DESO", 50, 600, QueueStatus.Active);
        s.run();
        if (difficulty === "brutal") expect(s.actions.unqueueFromProduction).toHaveBeenCalledWith(QueueType.Infantry, "DESO", ObjectType.Vehicle, 1);
        else expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });
    test("a cash-starved opening reserves income before starting low priority infantry", () => {
        const s = productionScenario(100);
        s.request(QueueType.Structures, "GAPOWR", 100, 800);
        s.request(QueueType.Infantry, "E1", 5, 200);
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledTimes(1);
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Structures, "GAPOWR", ObjectType.Building, 1);
    });
    test("empty aircraft and ship queues do not prevent reserving cash for urgent power", () => {
        const s = productionScenario();
        s.request(QueueType.Structures, "GAPOWR", 100, 800);
        s.request(QueueType.Infantry, "E1", 5, 200, QueueStatus.Active);
        s.run();
        expect(s.actions.pauseProduction).toHaveBeenCalledWith(QueueType.Infantry);
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
    });

    test("a high priority held queue resumes even when other queues have no requests", () => {
        const s = productionScenario();
        s.request(QueueType.Structures, "GAPOWR", 100, 800, QueueStatus.OnHold);
        s.request(QueueType.Infantry, "E1", 5, 200, QueueStatus.OnHold);
        s.run();
        expect(s.actions.resumeProduction).toHaveBeenCalledWith(QueueType.Structures);
        expect(s.actions.resumeProduction).not.toHaveBeenCalledWith(QueueType.Infantry);
    });

    test("equal priority requests across six queues cannot leave every queue on hold", () => {
        const s = productionScenario(0);
        for (const type of QUEUES) s.request(type, `unit-${type}`, 10, 1000, QueueStatus.OnHold);
        s.run();
        expect(s.actions.resumeProduction.mock.calls.length).toBeGreaterThan(0);
    });

    test("a refinery with lost miners rebuilds income before producing attack tanks", () => {
        const s = productionScenario(1500);
        s.owned.push({ refinery: true });
        s.request(QueueType.Vehicles, "MTNK", 40, 700);
        s.available.get(QueueType.Vehicles)!.push({ name: "CMIN", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "CMIN", ObjectType.Vehicle, 1);
        expect(s.requests.has("CMIN")).toBe(false);
    });

    test("a planned refinery's supplied miner leaves the idle vehicle queue available for armor", () => {
        const s = productionScenario(3000, "brutal");
        s.owned.push({ name: "NAREFN", refinery: true }, { name: "HARV", harvester: true }, { name: "HTNK" }, { name: "HTNK" });
        Object.assign(s.request(QueueType.Structures, "NAREFN", 50, 2000), { refinery: true, freeUnit: "HARV" });
        s.request(QueueType.Vehicles, "HTNK", 75, 900);
        s.available.get(QueueType.Vehicles)!.push({ name: "HARV", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTNK", ObjectType.Vehicle, 1);
        expect(s.actions.queueForProduction).not.toHaveBeenCalledWith(QueueType.Vehicles, "HARV", ObjectType.Vehicle, 1);
    });

    test("the allied first tank is followed by armor while the second refinery supplies its miner", () => {
        const s = productionScenario(3000, "brutal");
        s.country("Americans");
        s.owned.push({ name: "GAREFN", refinery: true }, { name: "CMIN", harvester: true }, { name: "MTNK" });
        Object.assign(s.request(QueueType.Structures, "GAREFN", 50, 2000), { refinery: true, freeUnit: "CMIN" });
        s.request(QueueType.Vehicles, "MTNK", 75, 700);
        s.available.get(QueueType.Vehicles)!.push({ name: "CMIN", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "MTNK", ObjectType.Vehicle, 1);
    });

    test("an active refinery with a supplied miner avoids buying the same economic unit twice", () => {
        const s = productionScenario(3000, "brutal");
        s.owned.push({ name: "NAREFN", refinery: true }, { name: "HARV", harvester: true }, { name: "HTNK" }, { name: "HTNK" });
        Object.assign(s.request(QueueType.Structures, "NAREFN", 50, 2000, QueueStatus.Active), { refinery: true, freeUnit: "HARV" });
        Object.assign(s.queues.get(QueueType.Structures)!.items[0].rules, { refinery: true, freeUnit: "HARV" });
        s.request(QueueType.Vehicles, "HTNK", 75, 900);
        s.available.get(QueueType.Vehicles)!.push({ name: "HARV", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTNK", ObjectType.Vehicle, 1);
    });

    test("loss of the last miner does not wait for a refinery that has not completed", () => {
        const s = productionScenario(3000, "brutal");
        s.owned.push({ name: "NAREFN", refinery: true }, { name: "HTNK" }, { name: "HTNK" });
        Object.assign(s.request(QueueType.Structures, "NAREFN", 50, 2000), { refinery: true, freeUnit: "HARV" });
        s.request(QueueType.Vehicles, "HTNK", 75, 900);
        s.available.get(QueueType.Vehicles)!.push({ name: "HARV", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HARV", ObjectType.Vehicle, 1);
    });

    test("an already funded miner is completed instead of cancelled when a refinery is planned", () => {
        const s = productionScenario(3000, "brutal");
        s.owned.push({ name: "NAREFN", refinery: true }, { name: "HARV", harvester: true }, { name: "HTNK" }, { name: "HTNK" });
        Object.assign(s.request(QueueType.Structures, "NAREFN", 50, 2000), { refinery: true, freeUnit: "HARV" });
        s.request(QueueType.Vehicles, "HTNK", 75, 900);
        const miner = { name: "HARV", cost: 1400, type: ObjectType.Vehicle, harvester: true };
        s.available.get(QueueType.Vehicles)!.push(miner);
        s.requests.set("HARV", { priority: 90, specificLocation: null });
        s.queues.set(QueueType.Vehicles, { type: QueueType.Vehicles, status: QueueStatus.Active,
            items: [{ rules: miner, quantity: 1 }], size: 1 });
        s.run();
        expect(s.actions.unqueueFromProduction).not.toHaveBeenCalled();
        expect(s.actions.pauseProduction).not.toHaveBeenCalledWith(QueueType.Vehicles);
    });

    test.each(["normal", "brutal"] as const)("%s never assumes an unsupplied refinery creates a miner", difficulty => {
        const s = productionScenario(3000, difficulty);
        s.owned.push({ name: "NAREFN", refinery: true }, { name: "HARV", harvester: true }, { name: "HTNK" }, { name: "HTNK" });
        Object.assign(s.request(QueueType.Structures, "NAREFN", 50, 2000), { refinery: true, freeUnit: "DOG" });
        s.request(QueueType.Vehicles, "HTNK", 40, 900);
        s.available.get(QueueType.Vehicles)!.push({ name: "HARV", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HARV", ObjectType.Vehicle, 1);
    });

    test.each([0, 2])("with %i refineries, saturated income leaves the tank queue available", refineries => {
        const s = productionScenario(2000);
        for (let i = 0; i < refineries; i++) s.owned.push({ refinery: true }, { harvester: true }, { harvester: true });
        s.request(QueueType.Vehicles, "HTNK", 40, 900);
        s.available.get(QueueType.Vehicles)!.push({ name: "HARV", cost: 1400, type: ObjectType.Vehicle, harvester: true });
        s.run();
        expect(s.actions.queueForProduction).toHaveBeenCalledWith(QueueType.Vehicles, "HTNK", ObjectType.Vehicle, 1);
    });
});

describe("AI base investment", () => {
    test("cloned API rule data still counts existing factories toward the building cap", () => {
        const factory = { name: "GAWEAP", type: ObjectType.Building } as any;
        const game = { getVisibleUnits: (_name: string, _relation: string, predicate: (rules: any) => boolean) => predicate({ ...factory }) ? [1] : [] };
        const priority = new BasicBuilding(15, 1).getPriority(game as any, { name: "bot", credits: 5000 } as any, factory, null);
        expect(priority).toBeLessThanOrEqual(0);
    });

    test("an enemy refinery near an expansion does not satisfy our local refinery requirement", () => {
        let owner = "enemy";
        const units = [
            { id: 1, owner: "bot", tile: { rx: 0, ry: 0 }, rules: { constructionYard: true } },
            { id: 2, owner: "bot", rules: { harvester: true } },
            { id: 3, owner: "bot", rules: { harvester: true } },
        ];
        const game = {
            getVisibleUnits: (_name: string, _relation: string, predicate: (rules: any) => boolean) => units.filter(u => predicate(u.rules)).map(u => u.id),
            getGameObjectData: (id: number) => id === 4 ? { id, name: "GAREFN", owner, rules: { refinery: true } } : units.find(u => u.id === id),
            getUnitData: () => ({ owner, rules: { refinery: true } }),
            getUnitsInArea: () => [4],
            rulesApi: { aircraftRules: new Map(), buildingRules: new Map([["GAREFN", { refinery: true }]]) },
        };
        const rules = new ResourceCollectionBuilding(10, 3);
        const player = { name: "bot" } as any;
        expect(rules.getMaxCount(game as any, player, {} as any, null)).toBe(3);
        owner = "bot";
        expect(rules.getMaxCount(game as any, player, {} as any, null)).toBe(2);
    });

    test("refineries approach visible ore even on maps without ore-spawning terrain", () => {
        const conyard = {
            tile: { rx: 0, ry: 0 }, foundation: { width: 1, height: 1 },
            rules: { constructionYard: true, baseNormal: true, type: ObjectType.Building },
        };
        const hidden = { id: "hidden", rx: -8, ry: 0 };
        const visible = { id: "visible", rx: 8, ry: 0 };
        const game = {
            getVisibleUnits: (_name: string, _relation: string, predicate: (rules: any) => boolean) => predicate(conyard.rules) ? [1] : [],
            getGameObjectData: () => conyard, getUnitData: () => conyard,
            getBuildingPlacementData: () => ({ foundation: { width: 2, height: 2 } }),
            canPlaceBuilding: () => true,
            mapApi: {
                getAllTilesResourceData: () => [{ tile: hidden, ore: 0, gems: 50, spawnsOre: false }, { tile: visible, ore: 20, gems: 0, spawnsOre: false }],
                isVisibleTile: (tile: any) => tile.id === "visible",
                getTilesInRect: () => [hidden, visible],
            },
        };
        expect(new ResourceCollectionBuilding(10, 3).getPlacementLocation(
            game as any, { name: "bot" } as any, { name: "GAREFN", adjacent: 8 } as any,
        )?.rx).toBe(8);
    });
});

function threat(land: number, air: number, defence: number, ourAA = 0) {
    return new GlobalThreat(0.5, land, air, 0, defence, 0, 0, ourAA, 0);
}

describe("brutal adaptive compositions", () => {
    test("an unscouted opponent gets an early mixed tank wave instead of a random late tech squad", () => {
        const result = selectAdaptiveComposition(DEFAULT_COMPOSITIONS, Object.keys(DEFAULT_COMPOSITIONS), null, 2)!;
        expect(result.composition.MTNK).toBeGreaterThan(result.composition.FV);
        expect(result.maximumUnits).toBe(6);
    });

    test("observed air superiority changes the next wave to substantial mobile anti-air", () => {
        const result = selectAdaptiveComposition(DEFAULT_COMPOSITIONS, ["sovietTanks", "sovietArtillery"], threat(5, 30, 50, 2), 4)!;
        expect(result.composition.HTK).toBeGreaterThanOrEqual(result.composition.HTNK);
        expect(result.composition.V3).toBeUndefined();
    });

    test("fortified opponents get escorted artillery when the technology is available", () => {
        const result = selectAdaptiveComposition(DEFAULT_COMPOSITIONS, ["alliedTanks", "alliedArtillery"], threat(5, 0, 20), 4)!;
        expect(result.composition.SREF).toBeGreaterThan(0);
        expect(result.composition.MTNK).toBeGreaterThanOrEqual(result.composition.SREF);
        expect(result.composition.FV).toBeGreaterThan(0);
        expect(result.maximumUnits).toBe(12);
        expect(DEFAULT_COMPOSITIONS.alliedArtillery.composition).toEqual({ SREF: 2, MTNK: 1 });
    });

    test("unavailable siege units never enter the requested composition", () => {
        const result = selectAdaptiveComposition(DEFAULT_COMPOSITIONS, ["alliedTanks"], threat(0, 0, 50), 4)!;
        expect(result.composition.SREF).toBeUndefined();
        expect(result.composition.MTNK).toBeGreaterThan(0);
    });

    test("barracks-only openings still produce an available force", () => {
        expect(selectAdaptiveComposition(DEFAULT_COMPOSITIONS, ["conscripts"], null, 1)?.composition).toEqual({ E2: 1 });
        expect(selectAdaptiveComposition(DEFAULT_COMPOSITIONS, [], null, 1)).toBeNull();
    });
});
