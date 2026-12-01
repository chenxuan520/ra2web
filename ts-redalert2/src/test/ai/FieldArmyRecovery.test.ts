import { expect, test } from "bun:test";
import { ArmorType } from "../../game/type/ArmorType";
import { MovementZone, ObjectType, SpeedType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { FieldArmyMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/fieldArmyMission";
import { estimateLocalEngagement } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/localEngagement";
import { shouldHoldTrickleAssault } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/brutalAssaultBrain";

function scenario(tankCount: number, threatX: number, country = "Russians") {
    let tick = 7000;
    const allied = country === "Americans";
    const tank = allied ? "MTNK" : "HTNK";
    const tankHitPoints = allied ? 300 : 400;
    const yard = allied ? "GACNST" : "NACNST";
    const factory = allied ? "GAWEAP" : "NAWEAP";
    const own: any[] = Array.from({ length: tankCount }, (_, i) => ({
        id: i + 1, name: tank, owner: "bot", type: ObjectType.Vehicle, zone: ZoneType.Ground,
        tile: { rx: 0, ry: i % 2 }, hitPoints: tankHitPoints, maxHitPoints: tankHitPoints,
        rules: { name: tank, type: ObjectType.Vehicle, movementZone: MovementZone.Normal, isSelectableCombatant: true },
    }));
    own.push({ id: 20, owner: "bot", name: yard, type: ObjectType.Building, tile: { rx: 0, ry: 0 },
        rules: { name: yard, type: ObjectType.Building, constructionYard: true } });
    own.push({ id: 21, owner: "bot", name: factory, type: ObjectType.Building, tile: { rx: 0, ry: 2 },
        rules: { name: factory, type: ObjectType.Building, weaponsFactory: true } });
    const enemies: any[] = [30, 31].map((id, index) => ({
        id, owner: "enemy", name: "HTNK", type: ObjectType.Vehicle, zone: ZoneType.Ground,
        tile: { rx: threatX, ry: index },
        rules: { name: "HTNK", type: ObjectType.Vehicle, movementZone: MovementZone.Normal,
            isSelectableCombatant: true, primary: "120mm" },
    }));
    const game: any = {
        getCurrentTick: () => tick,
        getPlayerData: (name: string) => name === "bot"
            ? { name, startLocation: new Vector2(), credits: 62, country: { name: country } }
            : { name, isCombatant: true },
        getPlayers: () => ["bot", "enemy"],
        areAlliedPlayers: (a: string, b: string) => a === b,
        getVisibleUnits: (_name: string, relation: string, predicate = (_rules: any) => true) =>
            (relation === "self" ? own : enemies).filter(unit => predicate(unit.rules)).map(unit => unit.id),
        getUnitData: (id: number) => [...own, ...enemies].find(unit => unit.id === id),
        getGameObjectData: (id: number) => [...own, ...enemies].find(unit => unit.id === id),
        mapApi: {
            getStartingLocations: () => [new Vector2(), new Vector2(70, 0)],
            getRealMapSize: () => ({ width: 80, height: 80 }),
            getTile: (rx: number, ry: number) => ({ rx, ry }),
            isVisibleTile: () => false,
        },
    };
    let defensiveRadius: number | undefined;
    let giInterceptionTarget: number | undefined;
    const controller = new MissionController(() => {});
    const army = new FieldArmyMission(null, controller, () => {});
    Object.assign(army, { squad: {
        setAirSafety() {}, setAttackArea() {},
        onAiUpdate(_context: unknown, _mission: unknown, _logger: unknown, interception?: { target: { id: number } }) {
            giInterceptionTarget = interception?.target.id;
        },
        setDefensiveRadius(value: number | undefined) { defensiveRadius = value; },
    } });
    for (let id = 1; id <= tankCount; id++) army.addUnit(id);
    const context: any = { game, difficulty: "brutal", player: { name: "bot", production: { getAvailableObjects: () => [] } },
        matchAwareness: { getMainRallyPoint: () => new Vector2(10, 0), getThreatCache: () => null } };
    return { army, own, enemies, game, at(value: number) { tick = value; },
        useCampaign(plan: unknown) { context.campaign = plan; },
        run(difficulty: "normal" | "brutal" = "brutal") { context.difficulty = difficulty; army.onAiUpdate(context); },
        radius: () => defensiveRadius, giTarget: () => giInterceptionTarget };
}

function earlyPressureScenario(tanks = 4) {
    const f = scenario(tanks, 80);
    f.game.mapApi.getStartingLocations = () => [new Vector2(), new Vector2(45, 0)];
    for (const enemy of f.enemies) enemy.veteranLevel = 0;
    return f;
}

test("four fresh basic tanks can pressure two fully observed rookie tanks before a six-unit wave", () => {
    const f = earlyPressureScenario(); f.run();
    expect(f.army.isAttacking()).toBe(true);
});

function loneRookieVehicle(name: "HTNK" | "DRON", threatX: number) {
    const f = scenario(4, threatX, "Americans");
    f.game.mapApi.getStartingLocations = () => [new Vector2(), new Vector2(80, 0)];
    f.enemies.pop();
    const [enemy] = f.enemies;
    enemy.name = enemy.rules.name = name;
    enemy.veteranLevel = 0;
    if (name === "DRON") {
        enemy.rules.primary = "DroneJump";
        enemy.rules.trainable = false;
        enemy.rules.strength = 100;
    }
    return f;
}

test.each([["HTNK", true], ["DRON", false]] as const)("a distant rookie %s gives the correct small tank launch decision", (name, shouldAttack) => {
    const f = loneRookieVehicle(name, 80);
    f.run();
    expect(f.army.isAttacking()).toBe(shouldAttack);
});

test("a visible Terror Drone at home still triggers immediate field defense", () => {
    const f = loneRookieVehicle("DRON", 8);
    f.run();
    expect(f.army.getInterceptionTargetId()).toBe(f.enemies[0].id);
    expect(f.army.getAttackArea().x).toBe(8);
    expect(f.radius()).toBe(25);
});

test.each(["damaged", "unknown-hp", "elite", "unknown-veterancy", "heavy", "tower", "garrison", "air"])("early pressure is vetoed by %s", reason => {
    const f = earlyPressureScenario();
    if (reason === "damaged") f.own[0].hitPoints--;
    if (reason === "unknown-hp") delete f.own[0].hitPoints;
    if (reason === "elite") f.enemies[0].veteranLevel = 1;
    if (reason === "unknown-veterancy") delete f.enemies[0].veteranLevel;
    if (reason === "heavy") { f.enemies[0].name = "APOC"; f.enemies[0].rules.name = "APOC"; }
    if (reason === "tower" || reason === "garrison") f.enemies.push({ id: 90, owner: "enemy", name: reason === "tower" ? "NALASR" : "CAHSE01",
        type: ObjectType.Building, tile: { rx: 80, ry: 5 }, rules: { type: ObjectType.Building,
            ...(reason === "tower" ? { primary: "Vulcan" } : { canBeOccupied: true }) } });
    if (reason === "air") f.enemies.push({ id: 91, owner: "enemy", name: "JUMPJET", type: ObjectType.Infantry, zone: ZoneType.Air,
        tile: { rx: 80, ry: 5 }, rules: { type: ObjectType.Infantry, movementZone: MovementZone.Fly, isSelectableCombatant: true, primary: "20mm" } });
    f.run(); expect(f.army.isAttacking()).toBe(false);
});

test("the new opportunity does not release a three-tank incomplete force", () => {
    const f = earlyPressureScenario(3); f.run();
    expect(f.army.isAttacking()).toBe(false);
});

test("four tanks do not use the opportunity against an equal rookie tank force", () => {
    const f = earlyPressureScenario(); f.enemies.push({ ...f.enemies[0], id: 32 }, { ...f.enemies[1], id: 33 }); f.run();
    expect(f.army.isAttacking()).toBe(false);
});

test("moving one known enemy into the approach band retains the defensive interception radius", () => {
    const f = earlyPressureScenario(); f.enemies[0].tile.rx = 40; f.run();
    expect(f.radius()).toBe(25); expect(f.army.isAttacking()).toBe(false); expect(f.army.getAttackArea().x).toBe(40);
});

test("two surviving tanks regroup at home instead of chasing a distant approaching column", () => {
    const f = scenario(2, 40);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
    expect(f.army.getAttackArea().distanceTo(new Vector2())).toBeLessThanOrEqual(4);
    expect(f.radius()).toBe(7);
});

test("an assembled four-tank force can still intercept visible approaching armor on a known close opening", () => {
    const f = scenario(4, 40);
    f.game.mapApi.getStartingLocations = () => [new Vector2(), new Vector2(45, 0)];
    f.run();
    expect(f.army.getAttackArea().x).toBe(40);
    expect(f.radius()).toBe(25);
});

test("an incomplete force still responds when enemy armor is already inside the base", () => {
    const f = scenario(2, 10);
    f.run();
    expect(f.army.getAttackArea().x).toBe(10);
    expect(f.radius()).toBe(25);
});

test.each([5, 6])("an Allied interception keeps its visible Rhino for GI support with %i Grizzlies", tankCount => {
    const f = scenario(tankCount, 40, "Americans");
    f.enemies[0].tile.rx = 42;
    for (const id of [40, 41]) {
        f.own.push({ id, name: "E1", owner: "bot", type: ObjectType.Infantry, zone: ZoneType.Ground,
            tile: { rx: 0, ry: 1 }, hitPoints: 125, maxHitPoints: 125,
            rules: { name: "E1", type: ObjectType.Infantry, isSelectableCombatant: true } });
        f.army.addUnit(id);
    }
    f.run();
    expect(f.army.isAttacking()).toBe(tankCount === 6);
    expect(f.giTarget()).toBe(31);

    const [rhino] = f.enemies.splice(1, 1);
    f.at(7006);
    f.run();
    expect(f.giTarget()).toBeUndefined();

    f.enemies.push(rhino);
    for (const enemy of f.enemies) enemy.tile.rx = 8;
    f.at(7012);
    f.run();
    expect(f.giTarget()).toBeUndefined();
    f.at(7030);
    f.run();
    expect(f.army.getAttackArea().x).toBe(8);
    expect(f.giTarget()).toBeUndefined();
});

function addMiner(f: ReturnType<typeof scenario>) {
    f.own.push({
        id: 22, name: "HARV", owner: "bot", type: ObjectType.Vehicle, tile: { rx: 0, ry: 5 },
        rules: { name: "HARV", type: ObjectType.Vehicle, harvester: true },
    });
}

function scoutOpening(tanks: number, contacts: string[], threatX = 80) {
    const f = earlyPressureScenario(tanks);
    addMiner(f);
    f.enemies.splice(0, f.enemies.length, ...contacts.map((name, index) => {
        const harvester = name === "HARV" || name === "CMIN";
        const type = harvester ? ObjectType.Vehicle : ObjectType.Infantry;
        return {
            id: 30 + index, name, owner: "enemy", type, zone: ZoneType.Ground,
            tile: { rx: threatX, ry: index },
            rules: { name, type, harvester, isSelectableCombatant: !harvester },
        };
    }));
    return f;
}

test.each([
    { tanks: 4, contacts: ["HARV"] },
    { tanks: 4, contacts: ["DOG"] },
    { tanks: 5, contacts: ["ADOG", "CMIN"] },
])("the opening reserve needs better scouting before launching $tanks tanks past $contacts", ({ tanks, contacts }) => {
    const f = scoutOpening(tanks, contacts);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
    expect(f.army.getAttackArea()).toEqual(new Vector2(4, 0));
});

test("a visible enemy building allows four tanks to launch and continue after it leaves sight", () => {
    const f = scoutOpening(4, ["HARV"]);
    f.enemies.push({
        id: 32, name: "NAPOWR", owner: "enemy", type: ObjectType.Building, tile: { rx: 80, ry: 0 },
        rules: { name: "NAPOWR", type: ObjectType.Building },
    });
    f.run();
    expect(f.army.isAttacking()).toBe(true);

    f.enemies.pop();
    f.at(7030);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
    expect(f.army.getAttackArea().x).toBe(80);
});

test("combat infantry alongside the scout counts as opening intelligence", () => {
    const f = scoutOpening(4, ["DOG", "E2"]);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
});

test("V6 still uses observed enemy movement and nearby static defenses to hold an outnumbered force", () => {
    const f = scenario(3, 34);
    f.enemies.push(...f.enemies.slice().map(unit => ({ ...unit, id: unit.id + 2, tile: { ...unit.tile } })));
    const armor = f.own.slice(0, 3);
    f.own.push({ id: 22, name: "NALASR", owner: "bot", type: ObjectType.Building, tile: { rx: 4, ry: 0 },
        rules: { name: "NALASR", type: ObjectType.Building, primary: "Laser" } });
    const shouldHold = () => shouldHoldTrickleAssault(f.game.getCurrentTick(), 1, armor, f.enemies, 0, 0, false, f.game, "bot", true);
    expect(shouldHold()).toBe(false);

    f.at(7030);
    for (const enemy of f.enemies) enemy.tile.rx = 29;
    expect(shouldHold()).toBe(true);

    f.own.pop();
    expect(shouldHold()).toBe(false);
});

test("six tanks, an expired opening, siege support and Normal can still launch into miner-only intel", () => {
    const sixTanks = scoutOpening(6, ["HARV"]);
    const late = scoutOpening(4, ["HARV"]);
    late.at(9000);
    const siege = scoutOpening(4, ["HARV"]);
    siege.own.push({ id: 25, name: "V3", owner: "bot", type: ObjectType.Vehicle, zone: ZoneType.Ground,
        tile: { rx: 0, ry: 0 }, rules: { name: "V3", type: ObjectType.Vehicle } });
    siege.army.addUnit(25);
    for (const f of [sixTanks, late, siege]) {
        f.run();
        expect(f.army.isAttacking()).toBe(true);
    }
    const normal = scoutOpening(4, ["HARV"]);
    normal.run("normal");
    expect(normal.army.isAttacking()).toBe(true);
});

test.each([10, 40])("the launch guard still allows defensive response to visible intruders at %i tiles", threatX => {
    const f = scoutOpening(4, ["DOG", "ADOG"], threatX);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
    expect(f.radius()).toBe(25);
    expect(f.army.getAttackArea().x).toBe(threatX);
});

function outerReserveScenario() {
    const f = scenario(4, 40);
    // Equal opposing armour isolates the interception threshold from late advantage attacks.
    f.enemies.push({ ...f.enemies[0], id: 32 }, { ...f.enemies[1], id: 33 });
    return f;
}

test("a Soviet reserve holds a distant four-tank interception until tick 10000 without observed home gems", () => {
    const f = outerReserveScenario();
    addMiner(f);
    f.game.mapApi.getTilesInRect = () => [{ rx: 6, ry: 0 }, { rx: 33, ry: 0 }];
    f.game.mapApi.getTileResourceData = () => { throw new Error("Read hidden or distant gem amount"); };
    f.game.mapApi.isVisibleTile = (tile: { rx: number }) => tile.rx === 33;
    f.run();
    expect(f.army.getAttackArea().x).toBeLessThanOrEqual(4);
    expect(f.radius()).toBe(7);
    f.at(9999);
    f.run();
    expect(f.radius()).toBe(7);
    f.at(10000);
    f.run();
    expect(f.radius()).toBe(25);
    f.at(10030);
    f.run();
    expect(f.army.getAttackArea().x).toBe(40);
});

test("only the first simultaneous factory and miner observation can extend the Soviet reserve window", () => {
    const f = outerReserveScenario();
    const factory = f.own.pop()!;
    const resource = { tile: { rx: 32, ry: 0 }, gems: 3 };
    let observations = 0;
    f.game.mapApi.isVisibleTile = (tile: { rx: number }) => tile.rx === 32;
    f.game.mapApi.getTilesInRect = () => [resource.tile];
    f.game.mapApi.getTileResourceData = () => { observations++; return resource; };
    f.run();
    f.own.push(factory);
    f.at(7050);
    f.run();
    expect(observations).toBe(0);

    addMiner(f);
    f.at(7100);
    f.run();
    expect(observations).toBe(1);
    resource.gems = 0;
    f.at(11999);
    f.run();
    expect(f.radius()).toBe(7);
    f.at(12000);
    f.run();
    expect(f.radius()).toBe(25);
    expect(observations).toBe(1);
});

test("a later gem discovery does not extend a previously observed Soviet opening", () => {
    const f = outerReserveScenario();
    addMiner(f);
    let revealed = false;
    f.game.mapApi.getTilesInRect = () => [{ rx: 32, ry: 0 }];
    f.game.mapApi.getTileResourceData = () => ({ gems: 3 });
    f.game.mapApi.isVisibleTile = (tile: { rx: number }) => revealed && tile.rx === 32;
    f.run();
    revealed = true;
    f.at(10000);
    f.run();
    expect(f.radius()).toBe(25);
});

test("the reserve gates a new distant Soviet assault until eight tanks are assigned", () => {
    const f = scenario(7, 80);
    addMiner(f);
    f.game.mapApi.getStartingLocations = () => [new Vector2()];
    for (const enemy of f.enemies) enemy.veteranLevel = 0;
    f.run();
    expect(f.army.isAttacking()).toBe(false);
    f.own.push({ ...f.own[0], id: 8 });
    f.army.addUnit(8);
    f.at(7030);
    f.run();
    expect(f.army.isAttacking()).toBe(true);

    f.army.removeUnit(8);
    f.at(7060);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
});

test("the Soviet opening reserve does not prevent direct home defence or a pure-air attack", () => {
    const home = scenario(4, 10);
    addMiner(home);
    home.run();
    expect(home.army.getAttackArea().x).toBe(10);
    expect(home.radius()).toBe(25);

    for (const [tankCount, attacking] of [[0, true], [4, false]] as const) {
        const f = scenario(tankCount, 80);
        addMiner(f);
        f.own.push({
            id: 23, name: "ZEP", owner: "bot", type: ObjectType.Aircraft, zone: ZoneType.Air,
            tile: { rx: 0, ry: 0 }, hitPoints: 1000, maxHitPoints: 1000,
            rules: { name: "ZEP", type: ObjectType.Aircraft, isSelectableCombatant: true },
        });
        f.army.addUnit(23);
        f.run();
        expect(f.army.isAttacking()).toBe(attacking);
    }
});

test("the Soviet reserve leaves the normal profile, Allied profile and long-map interception available", () => {
    const normal = scenario(4, 40);
    const allied = scenario(4, 40, "Americans");
    for (const f of [normal, allied]) {
        addMiner(f);
        f.game.mapApi.getTilesInRect = () => { throw new Error("Unexpected resource classification"); };
    }
    normal.run("normal");
    expect(normal.army.getAttackArea().x).toBe(40);
    allied.run();
    expect(allied.army.getAttackArea().x).toBe(40);

    const long = scenario(4, 40);
    addMiner(long);
    long.game.mapApi.getRealMapSize = () => ({ width: 120, height: 80 });
    long.game.mapApi.getStartingLocations = () => [new Vector2(), new Vector2(81, 0)];
    long.run();
    expect(long.army.getAttackArea().x).toBe(40);
});

function reserveOpening() {
    const f = scenario(4, 40);
    f.game.mapApi.getRealMapSize = () => ({ width: 120, height: 80 });
    addMiner(f);
    f.enemies.push({
        id: 35, name: "CAOILD", owner: "enemy", type: ObjectType.Building, zone: ZoneType.Ground,
        tile: { rx: 105, ry: 0 }, rules: { name: "CAOILD", type: ObjectType.Building, capturable: true },
    });
    return f;
}

test("a distant captured oil derrick does not lift the opening reserve before outer contact", () => {
    const f = reserveOpening();
    f.run();
    expect(f.radius()).toBe(7);
    expect(f.army.getAttackArea()).toEqual(new Vector2(4, 0));

    f.enemies[0].tile.rx = 10;
    f.at(7030);
    f.run();
    expect(f.radius()).toBe(25);
    expect(f.army.getAttackArea().x).toBe(10);
});

test("a visible nearby enemy factory permits interception during the opening", () => {
    const f = reserveOpening();
    f.enemies.push({
        id: 36, name: "NAWEAP", owner: "enemy", type: ObjectType.Building, zone: ZoneType.Ground,
        tile: { rx: 35, ry: 0 }, rules: { name: "NAWEAP", type: ObjectType.Building, weaponsFactory: true },
    });
    f.run();
    expect(f.radius()).toBe(25);
    expect(f.army.getAttackArea().x).toBe(40);
});

test("a distant unexplored public start still permits outer interception on a large map", () => {
    const f = reserveOpening();
    f.game.mapApi.getStartingLocations = () => [new Vector2(), new Vector2(95, 0)];
    f.run();
    expect(f.radius()).toBe(25);
    expect(f.army.getAttackArea().x).toBe(40);
});

test("an enemy oil derrick remains a tactical target after the reserve window", () => {
    const f = reserveOpening();
    f.enemies.splice(0, 2);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
    f.at(10000);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
    expect(f.army.getAttackArea()).toEqual(new Vector2(105, 0));
});

function grizzliesFacingRhinos(threatX = 40, additionalRhinoX = threatX) {
    const f = scenario(4, threatX, "Americans");
    f.enemies.push(...f.enemies.map((unit, index) => ({ ...unit, id: 32 + index, tile: { rx: additionalRhinoX, ry: index + 2 } })));
    return f;
}

test("four unsupported Brutal Grizzlies hold near home until the observed Rhino column arrives", () => {
    const f = grizzliesFacingRhinos();
    f.run();
    expect(f.army.getAttackArea().distanceTo(new Vector2())).toBeLessThanOrEqual(4);
    expect(f.radius()).toBe(7);

    f.enemies[0].tile.rx = 10;
    f.at(7030);
    f.run();
    expect(f.army.getAttackArea().x).toBe(10);
    expect(f.radius()).toBe(25);
});

test("Normal and a Brutal response to only two approaching Rhinos retain outer interception", () => {
    const normal = grizzliesFacingRhinos();
    normal.run("normal");
    expect(normal.army.getAttackArea().x).toBe(40);
    expect(normal.radius()).toBe(25);

    const splitColumn = grizzliesFacingRhinos(40, 80);
    splitColumn.run();
    expect(splitColumn.army.getAttackArea().x).toBe(40);
    expect(splitColumn.radius()).toBe(25);
});

test("a standalone infantry assault veto does not block outer interception", () => {
    const f = scenario(4, 40, "Americans");
    for (let id = 40; id < 48; id++) f.enemies.push({
        id, owner: "enemy", name: "E2", type: ObjectType.Infantry, zone: ZoneType.Ground,
        tile: { rx: 45, ry: id - 40 },
        rules: { name: "E2", type: ObjectType.Infantry, isSelectableCombatant: true, primary: "M1Carbine" },
    });
    f.run();
    expect(f.army.getAttackArea().x).toBe(40);
    expect(f.radius()).toBe(25);
});

function addLightHomeDefence(f: ReturnType<typeof scenario>) {
    f.enemies.push({ id: 35, name: "NALASR", owner: "enemy", type: ObjectType.Building, zone: ZoneType.Ground,
        tile: { rx: 80, ry: 2 }, rules: { name: "NALASR", type: ObjectType.Building, primary: "Vulcan" } });
    for (let id = 40; id < 43; id++) f.enemies.push({
        id, name: "E2", owner: "enemy", type: ObjectType.Infantry, zone: ZoneType.Ground,
        tile: { rx: 80, ry: id - 37 },
        rules: { name: "E2", type: ObjectType.Infantry, movementZone: MovementZone.Infantry,
            isSelectableCombatant: true, primary: "M1Carbine" },
    });
}

test("a healthy late three-tank numerical advantage can pressure a lightly defended two-tank opponent", () => {
    const f = scenario(3, 80);
    addLightHomeDefence(f);
    f.at(24000);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
    expect(f.army.getAttackArea().x).toBe(80);
    for (const unit of f.enemies) expect(Object.hasOwn(unit, "hitPoints")).toBe(false);
});

test("the numerical opportunity does not relax the early-game formation threshold", () => {
    const f = scenario(3, 80);
    addLightHomeDefence(f);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
});

test("three late tanks still do not attack an equal or larger tank force", () => {
    for (const count of [3, 4]) {
        const f = scenario(3, 80);
        while (f.enemies.length < count) f.enemies.push({ ...f.enemies[0], id: 30 + f.enemies.length });
        addLightHomeDefence(f);
        f.at(24000);
        f.run();
        expect(f.army.isAttacking()).toBe(false);
    }
});

test("damaged own armor does not trigger a small late-game opportunity attack", () => {
    const f = scenario(3, 80);
    addLightHomeDefence(f);
    f.own[0].hitPoints = 240;
    f.at(24000);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
});

test("a real high-tech cannon is not treated as light machinegun defence", () => {
    const f = scenario(3, 80);
    addLightHomeDefence(f);
    const tower = f.enemies.find(unit => unit.id === 35)!;
    tower.name = "ATESLA";
    tower.rules = { name: "ATESLA", type: ObjectType.Building, primary: "PrismShot" };
    f.at(24000);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
});

test("a small ground opportunity does not ignore visible air pressure", () => {
    const f = scenario(3, 80);
    addLightHomeDefence(f);
    f.enemies.push({ id: 50, name: "JUMPJET", owner: "enemy", type: ObjectType.Infantry, zone: ZoneType.Air,
        tile: { rx: 80, ry: 7 }, rules: { name: "JUMPJET", type: ObjectType.Infantry, movementZone: MovementZone.Fly,
            isSelectableCombatant: true, primary: "20mm" } });
    f.at(24000);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
});

test("unknown own health is not assumed to satisfy the healthy-armor exception", () => {
    const f = scenario(3, 80);
    addLightHomeDefence(f);
    delete f.own[0].hitPoints;
    f.at(24000);
    f.run();
    expect(f.army.isAttacking()).toBe(false);
});

function oilOutpostScenario(derrickX: number) {
    const f = scenario(8, 80);
    f.enemies.splice(0, f.enemies.length, {
        id: 30, name: "CAOILD", owner: "enemy", type: ObjectType.Building, zone: ZoneType.Ground,
        tile: { rx: derrickX, ry: 0 },
        rules: { name: "CAOILD", type: ObjectType.Building, capturable: true, produceCashAmount: 20 },
    });
    return f;
}

test("a Soviet armored assault searches the enemy start when its only observed target is a distant oil derrick", () => {
    const f = oilOutpostScenario(80);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
    expect(f.army.getAttackArea()).toEqual(new Vector2(70, 0));
});

test("a nearby oil derrick can be hit without becoming a distant remembered waypoint", () => {
    const f = oilOutpostScenario(20);
    f.run();
    expect(f.army.getAttackArea()).toEqual(new Vector2(20, 0));

    f.enemies.length = 0;
    for (const tank of f.own.filter(unit => unit.name === "HTNK")) tank.tile.rx = 49;
    f.at(7030);
    f.run();
    expect(f.army.getAttackArea()).toEqual(new Vector2(70, 0));
});

test("normal difficulty and late cleanup keep the available derrick objective", () => {
    const normal = oilOutpostScenario(80);
    normal.run("normal");
    expect(normal.army.getAttackArea()).toEqual(new Vector2(80, 0));

    const cleanup = oilOutpostScenario(80);
    cleanup.at(16000);
    cleanup.run();
    expect(cleanup.army.getAttackArea()).toEqual(new Vector2(80, 0));
});


function localContact(threatX = 39) {
    const f = scenario(4, threatX, "Americans");
    const tanks = f.own.filter(unit => unit.name === "MTNK");
    const gun = { damage: 50, rof: 50, range: 6, projectile: "shot", warhead: "shell", cellRangefinding: true };
    const projectile = { isAntiGround: true };
    const warhead = { verses: new Map([[ArmorType.Heavy, 1]]) };
    for (const tank of tanks) {
        tank.canMove = true;
        tank.tileElevation = tank.tile.z = tank.tile.ry = 0;
        Object.assign(tank.rules, { armor: ArmorType.Heavy, speedType: SpeedType.Track, primary: "105mm" });
        tank.primaryWeapon = { rules: gun, minRange: 0, maxRange: gun.range, cooldownTicks: 0,
            projectileRules: projectile, warheadRules: warhead };
    }
    for (const enemy of f.enemies) {
        enemy.tileElevation = enemy.tile.z = 0;
        enemy.veteranLevel = 0;
        Object.assign(enemy.rules, { armor: ArmorType.Heavy, speedType: SpeedType.Track });
    }
    f.game.rulesApi = { getWeapon: (name: string) => name === "120mm" ? { ...gun, damage: 75 } : undefined,
        getProjectile: () => projectile, getWarhead: () => warhead };
    const factory = f.own.find(unit => unit.name === "GAWEAP");
    factory.tile = { rx: 12, ry: 0, z: 0 };
    factory.foundation = { width: 4, height: 3 };
    f.game.mapApi.getTile = (rx: number, ry: number) => ({ rx, ry, z: 0 });
    f.game.mapApi.isVisibleTile = () => true;
    f.game.mapApi.isPassableTile = () => true;
    f.useCampaign({ intent: "defend", homeThreat: { asset: new Vector2(12, 0), position: new Vector2(threatX, 0),
        eta: 75, ground: 2, air: 0 }, incomePerTick: 0, reserveCredits: 700 });
    return { ...f, tanks, factory, assemble() {
        for (const tank of tanks) tank.tile.rx = threatX - 7;
    } };
}

test("a separated tank line covers a threatened factory before making a supported outer intercept", () => {
    const f = localContact();
    f.tanks[0].tile.rx = 31;
    f.run();
    expect(f.army.getInterceptionTargetId()).toBeUndefined();
    expect(f.radius()).toBe(7);
    const staging = f.army.getAttackArea();
    expect(staging.x).toBeGreaterThan(4);
    expect(staging.x).toBeLessThan(f.factory.tile.rx);
    expect(staging.distanceTo(new Vector2(12, 0))).toBeLessThanOrEqual(7);

    f.assemble();
    f.at(7006);
    f.run();
    expect(f.army.getInterceptionTargetId()).toBeUndefined();
    f.at(7030);
    f.run();
    expect(f.army.getInterceptionTargetId()).toBe(30);
    expect(f.radius()).toBe(25);

    // Fresh launch conservatism does not reverse an already selected
    // intercept solely because some barrels are reloading.
    for (const tank of f.tanks) tank.primaryWeapon.cooldownTicks = 36;
    f.at(7060);
    f.run();
    expect(f.army.getInterceptionTargetId()).toBe(30);
    expect(f.radius()).toBe(25);
});

test("the next fresh assault waits when only its lead tank can engage, but an active assault continues", () => {
    const f = localContact(65);
    f.tanks[0].tile.rx = 57;
    f.run();
    expect(f.army.isAttacking()).toBe(false);
    f.assemble();
    f.at(7030);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
    for (const tank of f.tanks.slice(1)) tank.tile.rx = 0;
    f.at(7060);
    f.run();
    expect(f.army.isAttacking()).toBe(true);
});

test("local-power uncertainty, Normal and real base defense preserve their original responses", () => {
    const inside = localContact(19);
    inside.tanks[0].tile.rx = 11;
    inside.run();
    expect(inside.army.getInterceptionTargetId()).toBe(30);
    expect(inside.radius()).toBe(25);

    const absentWeaponData = localContact();
    absentWeaponData.tanks[0].tile.rx = 31;
    absentWeaponData.game.rulesApi = undefined;
    absentWeaponData.run();
    expect(absentWeaponData.army.getInterceptionTargetId()).toBe(30);

    const normal = localContact();
    normal.tanks[0].tile.rx = 31;
    normal.run("normal");
    expect(normal.army.getInterceptionTargetId()).toBe(30);
});

test("visible local anti-armor power is separate from HP and excludes a blocked reserve", () => {
    const f = localContact();
    f.assemble();
    const estimate = () => estimateLocalEngagement(f.game, "bot", f.tanks, f.tanks, f.enemies,
        new Vector2(39, 0), 10, 15);
    const intact = estimate()!;
    expect(intact.fireRatio).toBeGreaterThan(1);
    expect(intact.coreHpRatio).toBe(1);
    f.tanks[0].hitPoints /= 2;
    const damaged = estimate()!;
    expect(damaged.fireRatio).toBe(intact.fireRatio);
    expect(damaged.coreHpRatio).toBeLessThan(intact.coreHpRatio);

    f.tanks[0].tile.rx = 27;
    f.game.mapApi.isPassableTile = (tile: { rx: number }) => tile.rx !== 29;
    const blocked = estimate()!;
    expect(blocked.fireRatio).toBeLessThan(intact.fireRatio);
    expect(blocked.coreHpRatio).toBe(1);
    f.game.mapApi.isVisibleTile = (tile: { rx: number }) => tile.rx !== 29;
    expect(estimate()).toBeUndefined();
});


test("a temporarily distant contact keeps one regroup interval and then returns to the ordinary decision", () => {
    const f = localContact();
    f.tanks[0].tile.rx = 31;
    f.run();
    expect(f.army.getInterceptionTargetId()).toBeUndefined();
    f.tanks[0].tile.rx = f.army.getAttackArea().x;
    f.at(7030);
    f.run();
    expect(f.army.getInterceptionTargetId()).toBeUndefined();
    f.at(7060);
    f.run();
    expect(f.army.getInterceptionTargetId()).toBe(30);
});


function productionPressure() {
    const f = localContact();
    const [rhino] = f.enemies.splice(0);
    const building = (id: number, name: string, rx: number, role: string) => ({
        id, name, owner: "enemy", type: ObjectType.Building, tile: { rx, ry: 0, z: 0 },
        foundation: { width: 4, height: 3 }, rules: { type: ObjectType.Building, name, [role]: true },
    });
    const factory = building(40, "NAWEAP", 70, "weaponsFactory");
    const refinery = building(41, "NAREFN", 77, "refinery");
    f.enemies.push(factory, refinery);
    for (const tank of f.tanks) tank.tile.rx = 55;
    const reached: number[] = [];
    f.game.mapApi.findPath = (_speed: unknown, _start: unknown, goal: { tile: { rx: number } }, options: any) => {
        reached.push(goal.tile.rx);
        expect(options.bestEffort).toBe(false);
        expect(options.excludeNodes({ ...goal, onBridge: true })).toBe(true);
        return [goal];
    };
    f.useCampaign({ intent: "press", incomePerTick: 0, reserveCredits: 0 });
    return { ...f, factory, refinery, rhino, reached };
}

test("a formed press converges on one proved facility and falls back after it disappears", () => {
    const f = productionPressure();
    f.run();
    expect(f.army.isAttacking()).toBe(true);
    expect(f.army.getAttackArea().x).toBe(64);
    expect(f.tanks.every(tank => f.army.isPressureCore(tank.id))).toBe(true);
    expect(f.reached).toEqual([64]);

    for (const tank of f.tanks) tank.tile.rx = 60;
    f.at(7600);
    f.run();
    f.at(7930);
    f.run();
    expect(f.army.getAttackArea().x).toBe(64);
    expect(f.reached).toEqual([64]);

    f.enemies.splice(0, 1);
    f.at(7936);
    f.run();
    expect(f.tanks.some(tank => f.army.isPressureCore(tank.id))).toBe(false);
    expect(f.army.getAttackArea().x).toBe(f.refinery.tile.rx);
});

test("an unproved route can yield to another facility and a direct base attack ends the commitment", () => {
    const f = productionPressure();
    const originalPath = f.game.mapApi.findPath;
    f.game.mapApi.findPath = (...args: any[]) => {
        const path = originalPath(...args);
        return args[2].tile.rx < 70 ? [] : path;
    };
    f.run();
    expect(f.reached).toEqual([64, 71]);
    expect(f.army.getAttackArea().x).toBe(71);
    expect(f.army.isPressureCore(f.tanks[0].id)).toBe(true);

    f.rhino.tile.rx = 8;
    f.enemies.push(f.rhino);
    f.at(7006);
    f.run();
    expect(f.army.isPressureCore(f.tanks[0].id)).toBe(false);
    expect(f.army.getInterceptionTargetId()).toBe(f.rhino.id);
    expect(f.army.getAttackArea().x).toBe(8);
});

test("a press that makes no observed progress releases the reserved core and skips the stalled facility", () => {
    const f = productionPressure();
    f.run();
    f.at(7900);
    f.run();
    expect(f.army.isPressureCore(f.tanks[0].id)).toBe(false);
    expect(f.army.getAttackArea().x).toBe(f.refinery.tile.rx);
});


test("a committed press releases its core as soon as the remaining armor cannot support it", () => {
    const f = productionPressure();
    f.run();
    expect(f.army.isPressureCore(f.tanks[0].id)).toBe(true);
    f.tanks[0].hitPoints /= 2;
    f.at(7006);
    f.run();
    expect(f.tanks.some(tank => f.army.isPressureCore(tank.id))).toBe(false);
});


test("a press does not replace an unrelated visible attack already in progress", () => {
    const f = productionPressure();
    const miner = { ...f.rhino, tile: { rx: 65, ry: 0, z: 0 }, name: "HARV",
        rules: { ...f.rhino.rules, name: "HARV", harvester: true } };
    f.enemies.splice(0, f.enemies.length, miner);
    f.run();
    expect(f.army.getAttackArea().x).toBe(65);
    f.enemies.push(f.factory, f.refinery);
    f.at(7030);
    f.run();
    expect(f.army.isPressureCore(f.tanks[0].id)).toBe(false);
    expect(f.army.getAttackArea().x).toBe(65);
});


test("an infected tank remains controllable but cannot fill the press core or suppress home reserve", () => {
    const f = productionPressure();
    f.tanks[0].hasActiveParasite = true;
    f.run();
    expect(f.army.getUnitIds()).toContain(f.tanks[0].id);
    expect(f.army.isAttacking()).toBe(false);
    expect(f.tanks.some(tank => f.army.isPressureCore(tank.id))).toBe(false);
    expect(f.radius()).toBe(7);
});
