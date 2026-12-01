import { describe, expect, test } from "bun:test";
import { Coords } from "../../game/Coords";
import { AttackState, LandType, MovementZone, ObjectType, OrderType, StanceType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { BaseReserveMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/baseReserveMission";

const rifle = (maxRange: number) => ({
    maxRange, minRange: 0, cooldownTicks: 0, rules: { damage: 15, rof: 15, burst: 1 },
    projectileRules: { isAntiGround: true, subjectToWalls: true, subjectToCliffs: true }, warheadRules: {},
});

function infantry(id: number, name: string, rx: number, ry: number, owner = "bot") {
    return {
        id, name, owner, type: ObjectType.Infantry, tile: { rx, ry, z: 0 }, tileElevation: 0,
        worldPosition: Coords.tile3dToWorld(rx, ry, 0),
        zone: ZoneType.Ground, onBridge: false, hitPoints: 125, maxHitPoints: 125, canMove: true,
        isIdle: false, isFiring: false, attackState: AttackState.Idle, stance: StanceType.None,
        rules: { name, armor: 0, engineer: false, isSelectableCombatant: true, deployFire: name === "E1",
            deployFireWeapon: 1, movementZone: MovementZone.Infantry },
        primaryWeapon: rifle(4), secondaryWeapon: name === "E1" ? rifle(5) : undefined,
    };
}

function scenario(firstGuard = "E1") {
    const guards = [infantry(1, firstGuard, 10, 11), infantry(2, "E1", 11, 12)];
    guards[1].stance = StanceType.Deployed;
    const freeGi = infantry(3, "E1", 11, 9);
    const rival = infantry(80, "E1", 10, 14, "enemy");
    const engineer = infantry(90, "ENGINEER", 14, 11, "enemy");
    engineer.rules.engineer = true;
    engineer.rules.isSelectableCombatant = false;
    Object.assign(engineer, { primaryWeapon: undefined, hitPoints: undefined, maxHitPoints: undefined });
    const anchor = {
        id: 100, name: "GACNST", owner: "bot", type: ObjectType.Building,
        tile: { rx: 15, ry: 10, z: 0 }, foundation: { width: 3, height: 3 },
        rules: { constructionYard: true, weaponsFactory: false, capturable: true },
    };
    const own = [...guards, freeGi, anchor];
    const opponents = [rival, engineer];
    const start = new Vector2(11, 11);
    const mission = new BaseReserveMission(() => {});
    guards.forEach(guard => mission.addUnit(guard.id));
    const fog = new Set<string>(), wall = new Set<string>();
    let tick = 10_000;
    let engineerVisible = true;
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ startLocation: start }),
        getUnitData: (id: number) => [...own, ...opponents].find(unit => unit.id === id),
        getGameObjectData: (id: number) => [...own, ...opponents].find(unit => unit.id === id),
        rulesApi: { aircraftRules: new Map(), buildingRules: new Map(), vehicleRules: new Map(),
            infantryRules: new Map(guards.map(guard => [guard.name, guard.rules] as const)) },
        getVisibleUnits: (_player: string, side: string, filter = (_rules: any) => true) =>
            (side === "self" ? own : opponents.filter(unit => engineerVisible || unit !== engineer))
                .filter(unit => filter(unit.rules)).map(unit => unit.id),
        mapApi: {
            getTile: (rx: number, ry: number) => ({ rx, ry, z: 0, landType: wall.has(`${rx},${ry}`) ? LandType.Wall : LandType.Clear }),
            isVisibleTile: ({ rx, ry }: { rx: number; ry: number }) => !fog.has(`${rx},${ry}`),
        },
    };
    return {
        guards, engineer, anchor, mission, fog, wall,
        hideEngineer() { engineerVisible = false; },
        step() {
            const actionBatcher = new ActionBatcher();
            const context = {
                game, actionBatcher, difficulty: "brutal",
                player: { name: "bot", production: { getAvailableObjects: () => [] } },
                matchAwareness: {
                    getMainRallyPoint: () => start,
                    getHostilesNearPoint: () => [{ unitId: rival.id }],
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
