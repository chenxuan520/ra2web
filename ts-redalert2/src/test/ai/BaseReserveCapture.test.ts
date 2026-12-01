import { describe, expect, test } from "bun:test";
import { Coords } from "../../game/Coords";
import { AttackState, LandType, MovementZone, ObjectType, OrderType, StanceType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { BuildStatus } from "../../game/gameobject/Building";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { BaseReserveMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/baseReserveMission";
import { FieldArmyMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/fieldArmyMission";

const rifle = (maxRange: number) => ({
    maxRange, minRange: 0, cooldownTicks: 0, rules: { damage: 15, rof: 15, burst: 1 },
    projectileRules: { isAntiGround: true, subjectToWalls: true, subjectToCliffs: true }, warheadRules: {},
});

function infantry(id: number, name: string, rx: number, ry: number, owner = "bot") {
    return {
        id, name, owner, type: ObjectType.Infantry, tile: { rx, ry, z: 0 }, tileElevation: 0,
        worldPosition: Coords.tile3dToWorld(rx, ry, 0),
        zone: ZoneType.Ground, onBridge: false, hitPoints: 125, maxHitPoints: 125, canMove: true,
        isIdle: false, isFiring: false, attackState: AttackState.Idle, stance: StanceType.None, ammo: undefined as number | undefined,
        rules: { name, armor: 0, engineer: false, isSelectableCombatant: true, deployFire: name === "E1",
            deployFireWeapon: 1, movementZone: MovementZone.Infantry },
        primaryWeapon: rifle(4), secondaryWeapon: name === "E1" ? rifle(5) : undefined,
    };
}

function scenario(firstGuard = "E1", fieldArmy = false) {
    const guards = [infantry(1, firstGuard, 10, 11), infantry(2, "E1", 11, 12)];
    guards[1].stance = StanceType.Deployed;
    const freeGi = infantry(3, "E1", 11, 9);
    const rival = infantry(80, "E1", 10, 14, "enemy");
    const engineer = infantry(90, "ENGINEER", 14, 11, "enemy");
    engineer.rules.engineer = true;
    engineer.rules.isSelectableCombatant = false;
    Object.assign(engineer, { primaryWeapon: undefined, hitPoints: undefined, maxHitPoints: undefined });
    const anchor = {
        id: 100, name: fieldArmy ? "GAWEAP" : "GACNST", owner: "bot", type: ObjectType.Building,
        tile: { rx: 15, ry: 10, z: 0 }, foundation: { width: 3, height: 3 },
        buildStatus: BuildStatus.Ready,
        rules: { constructionYard: !fieldArmy, weaponsFactory: fieldArmy, capturable: true },
    };
    const own = [...guards, freeGi, anchor];
    const opponents = [rival, engineer];
    const start = new Vector2(11, 11);
    const controller = new MissionController(() => {});
    const mission = fieldArmy ? new FieldArmyMission(null, controller, () => {}) : new BaseReserveMission(() => {});
    controller.addMission(mission);
    guards.forEach(guard => mission.addUnit(guard.id));
    const fog = new Set<string>(), wall = new Set<string>();
    let tick = 10_000;
    let engineerVisible = true;
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: (name: string) => name === "bot"
            ? { name, startLocation: start, country: { name: "Americans" } } : { name, isCombatant: true },
        getPlayers: () => ["bot", "enemy"],
        areAlliedPlayers: (a: string, b: string) => a === b,
        getUnitData: (id: number) => [...own, ...opponents].find(unit => unit.id === id),
        getGameObjectData: (id: number) => [...own, ...opponents].find(unit => unit.id === id),
        rulesApi: { aircraftRules: new Map(), buildingRules: new Map(), vehicleRules: new Map(),
            infantryRules: new Map(guards.map(guard => [guard.name, guard.rules] as const)) },
        getVisibleUnits: (_player: string, side: string, filter = (_rules: any) => true) =>
            (side === "self" ? own : opponents.filter(unit => engineerVisible || unit !== engineer))
                .filter(unit => filter(unit.rules)).map(unit => unit.id),
        mapApi: {
            getStartingLocations: () => [start, new Vector2(90, 90)],
            getTile: (rx: number, ry: number) => ({ rx, ry, z: 0, landType: wall.has(`${rx},${ry}`) ? LandType.Wall : LandType.Clear }),
            isVisibleTile: ({ rx, ry }: { rx: number; ry: number }) => !fog.has(`${rx},${ry}`),
        },
    };
    return {
        guards, engineer, anchor, mission, fog, wall, own,
        hideEngineer() { engineerVisible = false; },
        step(difficulty: "brutal" | "normal" = "brutal") {
            const actionBatcher = new ActionBatcher();
            const context = {
                game, actionBatcher, difficulty,
                player: { name: "bot", production: { getAvailableObjects: () => [] } },
                matchAwareness: {
                    getMainRallyPoint: () => start,
                    getHostilesNearPoint: () => [{ unitId: rival.id }],
                    getThreatCache: () => null,
                },
            };
            const commands: unknown[][] = [];
            mission.onAiUpdate(context as any);
            actionBatcher.resolve({ orderUnits: (...args: unknown[]) => { commands.push(args); } } as any, game.mapApi as any);
            tick += 6;
            return commands;
        },
    };
}

describe("base reserve capture response", () => {
    test("both in-range reserve GIs attack directly with one order per defender", () => {
        const f = scenario();
        expect(f.step()).toEqual([[[1, 2], OrderType.Attack, f.engineer.id]]);
        expect(f.step()).toEqual([]);
    });

    test("a reserve conscript uses the same response for a capturable factory", () => {
        const f = scenario("E2");
        f.anchor.rules.constructionYard = false;
        f.anchor.rules.weaponsFactory = true;
        f.mission.removeUnit(2);
        expect(f.step()).toEqual([[[1], OrderType.Attack, f.engineer.id]]);
    });

    test("a standing GI needs actual range from its subcell position", () => {
        const f = scenario();
        // One GI's tile still lies on its range boundary, but its subcell does not.
        f.guards[0].worldPosition = Coords.tile3dToWorld(9.75, 11, 0);
        const commands = f.step();
        expect(commands.filter(([, order, target]) => order === OrderType.Attack && target === f.engineer.id))
            .toEqual([[[2], OrderType.Attack, f.engineer.id]]);
    });

    test("a defender firing a burst is left alone when the engineer appears", () => {
        const f = scenario();
        f.guards[0].isFiring = true;
        expect(f.step()).toEqual([[[2], OrderType.Attack, f.engineer.id]]);
    });

    test.each(["out of sight", "on a bridge", "on higher ground", "away from the anchor",
        "near an uncapturable anchor", "behind a wall", "beyond an unobserved tile"])(
        "the reserve keeps its usual defense when the engineer is %s", condition => {
            const f = scenario();
            f.mission.removeUnit(2);
            if (condition === "out of sight") f.hideEngineer();
            if (condition === "on a bridge") f.engineer.onBridge = true;
            if (condition === "on higher ground") f.engineer.tile.z = 1;
            if (condition === "away from the anchor") f.anchor.tile.rx = 21;
            if (condition === "near an uncapturable anchor") f.anchor.rules.capturable = false;
            if (condition === "behind a wall") f.wall.add("12,11");
            if (condition === "beyond an unobserved tile") f.fog.add("12,11");
            expect(f.step()).toEqual([[[1], OrderType.DeploySelected]]);
        },
    );

    test("a fading threat releases the special attack after the active burst", () => {
        const f = scenario();
        expect(f.step()).toEqual([[[1, 2], OrderType.Attack, f.engineer.id]]);
        f.guards[0].isFiring = true;
        f.hideEngineer();
        expect(f.step()).toEqual([[[2], OrderType.Stop]]);
        f.guards[0].isFiring = false;
        expect(f.step()).toContainEqual([[1], OrderType.Stop]);
        expect(f.step()).toContainEqual([[1], OrderType.DeploySelected]);
    });
});

describe("field army factory capture response", () => {
    const captureOrders = (commands: unknown[][], engineer: { id: number }) =>
        commands.filter(([, order, target]) => order === OrderType.Attack && target === engineer.id);

    test("retargets a deployed GI's next shot without interrupting active fire or changing assignments", () => {
        const f = scenario("E1", true);
        f.guards[0].stance = StanceType.Deployed;
        f.guards[0].attackState = AttackState.FireUp;
        f.guards[1].attackState = AttackState.PrepareToFire;
        f.guards[1].secondaryWeapon!.cooldownTicks = 3;

        expect(captureOrders(f.step(), f.engineer)).toEqual([[[2], OrderType.Attack, f.engineer.id]]);
        expect(captureOrders(f.step(), f.engineer)).toEqual([]);
        expect(f.mission.getUnitIds()).toEqual([1, 2]);
        f.hideEngineer();
        f.guards[1].attackState = AttackState.PrepareToFire;
        expect(f.step()).toEqual([]);
        f.guards[1].attackState = AttackState.Idle;
        expect(f.step()).toContainEqual([[2], OrderType.Stop]);
    });

    test.each(["a second ready factory", "an out-of-range deployed weapon", "empty ammunition", "no current visibility",
        "different terrain level", "a blocked shot", "unrelated ground", "first shot aiming", "normal difficulty"])(
        "leaves the field army's existing response in place with %s", condition => {
            const f = scenario("E1", true);
            if (condition === "a second ready factory") f.own.push({ ...f.anchor, id: 101 });
            if (condition === "an out-of-range deployed weapon") f.guards[1].secondaryWeapon!.maxRange = 2;
            if (condition === "empty ammunition") f.guards[1].ammo = 0;
            if (condition === "no current visibility") f.hideEngineer();
            if (condition === "different terrain level") f.anchor.tile.z = 1;
            if (condition === "a blocked shot") f.wall.add("12,12");
            if (condition === "unrelated ground") f.anchor.tile.rx = 21;
            if (condition === "first shot aiming") f.guards[1].attackState = AttackState.PrepareToFire;
            expect(captureOrders(f.step(condition === "normal difficulty" ? "normal" : "brutal"), f.engineer)).toEqual([]);
        },
    );
});
