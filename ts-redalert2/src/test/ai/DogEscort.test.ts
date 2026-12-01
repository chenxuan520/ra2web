import { describe, expect, test } from "bun:test";
import { MovementZone, ObjectType, OrderType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { DogEscortMission, dogEscortPoint } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/dogEscortMission";
import { FieldArmyMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/fieldArmyMission";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { BRUTAL_PARAMS } from "../../game/ai/thirdpartbot/builtIn/bot/strategy/brutalParams";
import { useLegacyAssaultDefaults } from "./legacyAssaultDefaults";

useLegacyAssaultDefaults();

function unit(id: number, name: string, x: number, y = 0, owner = "bot"): any {
    const infantry = name === "DOG" || name === "E2";
    return { id, name, owner, type: infantry ? ObjectType.Infantry : ObjectType.Vehicle,
        zone: ZoneType.Ground, tile: { rx: x, ry: y, z: 0 }, hitPoints: 100, maxHitPoints: 100,
        isIdle: true, canMove: true, rules: { name, type: infantry ? ObjectType.Infantry : ObjectType.Vehicle,
            movementZone: infantry ? MovementZone.Infantry : MovementZone.Normal, armor: 0, cost: name === "DOG" ? 200 : 900,
            harvester: name === "HARV", crusher: name === "HTNK", speedType: 0 },
        primaryWeapon: { maxRange: infantry ? name === "DOG" ? 1.5 : 4 : 5.75,
            rules: { damage: 30, rof: 30 }, projectileRules: { isAntiGround: true },
            warheadRules: { verses: new Map([[0, 1]]) } } };
}

function fixture(enabled = true, perimeterDog = false) {
    const objects = [unit(1, "HTNK", 10), unit(2, "HTNK", 10, 2), unit(3, "DOG", 3),
        unit(4, "HARV", 0), unit(5, "HARV", 0, 1)];
    const controller = new MissionController(() => {});
    const army = new FieldArmyMission(null, controller, () => {});
    army.addUnit(1); army.addUnit(2);
    const mission = new DogEscortMission(army, () => {}, enabled, () => perimeterDog);
    const orders: any[][] = [];
    let tick = 0, credits = 1000;
    const context: any = { difficulty: "brutal", game: {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ name: "bot", credits }),
        getUnitData: (id: number) => objects.find(u => u.id === id),
        getGameObjectData: (id: number) => objects.find(u => u.id === id),
        getVisibleUnits: (_name: string, relation: string, filter = (_: any) => true) => objects
            .filter(u => (relation === "enemy" ? u.owner === "enemy" : u.owner === "bot") && filter(u.rules)).map(u => u.id),
        mapApi: { getTile: (rx: number, ry: number) => ({ rx, ry }), isVisibleTile: () => true, isPassableTile: () => true },
    }, player: { name: "bot", production: { getAvailableObjects: () => [{ name: "DOG", cost: 200 }] } },
    matchAwareness: { getMainRallyPoint: () => new Vector2() },
    };
    return { mission, army, objects, orders, context,
        cash(value: number) { credits = value; },
        step(at = 0) { tick = at; const batcher = new ActionBatcher();
            const result = mission.onAiUpdate({ ...context, actionBatcher: batcher });
            batcher.resolve({ orderUnits: (...args: any[]) => orders.push(args) } as any); return result; },
    };
}

function captureThreatFixture(perimeterDog = false) {
    const f = fixture(true, perimeterDog);
    const yard = unit(90, "NACNST", 0);
    yard.rules = { name: "NACNST", type: ObjectType.Building, constructionYard: true, capturable: true };
    const engineer = unit(100, "ENGINEER", -5, 0, "enemy");
    engineer.type = ObjectType.Infantry;
    engineer.rules = { name: "ENGINEER", type: ObjectType.Infantry, armor: 0, engineer: true };
    delete engineer.primaryWeapon;
    delete engineer.hitPoints;
    delete engineer.maxHitPoints;
    f.objects.push(yard, engineer, unit(6, "DOG", 5, 1));
    f.mission.addUnit(3); f.mission.addUnit(6);
    f.context.game.mapApi.findPath = (_speed: unknown, from: unknown, to: unknown) => [to, from];
    return { ...f, engineer, yard };
}

function factoryCaptureThreatFixture() {
    const f = captureThreatFixture();
    f.yard.tile = { rx: 134, ry: 79, z: 0 };
    f.engineer.tile = { rx: 116, ry: 86, z: 0 };
    const factory = unit(91, "GAWEAP", 115, 86);
    factory.rules = { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true, capturable: true };
    const nearbyDog = f.objects.find(u => u.id === 3)!;
    nearbyDog.tile = { rx: 124, ry: 83, z: 0 };
    f.objects.push(factory);
    return { ...f, factory, nearbyDog };
}

function withDogHunt(enabled: number, run: () => void) {
    const params = BRUTAL_PARAMS.assault as Record<string, number>;
    const previous = params.dogHunt;
    Object.assign(params, { dogHunt: enabled });
    try { run(); } finally {
        if (previous === undefined) delete params.dogHunt;
        else params.dogHunt = previous;
    }
}

function huntFixture(infantryDistanceFromTank = 7) {
    const f = fixture();
    const enemyX = 10 + infantryDistanceFromTank;
    f.objects[2].tile.rx = enemyX - 5;
    f.objects.push(unit(6, "DOG", enemyX - 5, 2),
        unit(100, "E2", enemyX, 0, "enemy"), unit(101, "E2", enemyX, 2, "enemy"));
    f.mission.addUnit(3); f.mission.addUnit(6);
    return f;
}

describe("rhino dog escort", () => {
    test("funds a bounded screen after income and armor, not before the first tank", () => {
        const f = fixture();
        expect(f.step()).toMatchObject({ type: "request", unitNameToPriority: { DOG: 25 } });
        f.cash(199);
        expect(f.step(12).type).toBe("noop");
        f.cash(1000); f.army.removeUnit(2); f.army.removeUnit(1);
        expect(f.step(24).type).toBe("noop");
    });
    test("finishes a paid dog when cash drops instead of canceling and refunding it", () => {
        const f = fixture(); f.cash(0);
        f.context.player.production.getQueueData = () => ({ items: [{ rules: { name: "DOG" } }] });
        expect(f.step()).toMatchObject({ type: "request", unitNameToPriority: { DOG: 25 } });
    });
    test("normal profile never requests or commands an escort", () => {
        const f = fixture(); f.context.difficulty = "normal"; f.mission.addUnit(3);
        expect(f.step().type).toBe("noop"); expect(f.orders).toHaveLength(0);
    });
    test("only owns dogs and does not interrupt the tank's fire", () => {
        const f = fixture(); f.mission.addUnit(3); f.step();
        expect(f.orders.length).toBeGreaterThan(0);
        expect(f.orders.flatMap(order => order[0])).toEqual([3]);
        const first = f.orders.length; f.objects.find(u => u.id === 3)!.isIdle = false; f.step(12);
        expect(f.orders).toHaveLength(first);
    });
    test("ablation keeps admission identical but uses ordinary attack-move", () => {
        const a = fixture(), b = fixture(false);
        expect(a.step()).toEqual(b.step());
        a.mission.addUnit(3); b.mission.addUnit(3); a.step(12); b.step(12);
        expect(a.orders.at(-1)![1]).toBe(OrderType.Move);
        expect(b.orders.at(-1)![1]).toBe(OrderType.AttackMove);
    });
    test("will not pursue distant infantry past the screen", () => {
        const f = fixture(); f.mission.addUnit(3); f.objects[2].tile.rx = 10;
        f.objects.push(unit(100, "E2", 18, 0, "enemy")); f.step();
        expect(f.orders.every(order => order[1] !== OrderType.Attack)).toBe(true);
    });
    test("screen retreats from a nearby crusher and refuses unsafe locations", () => {
        const dog = unit(1, "DOG", 10), tank = unit(2, "HTNK", 10);
        const enemy = unit(3, "HTNK", 12, 0, "enemy");
        expect(dogEscortPoint(dog, tank, [enemy], new Vector2(30, 0), 0, () => true)!.x).toBeLessThan(10);
        expect(dogEscortPoint(dog, tank, [], new Vector2(30, 0), 0, () => false)).toBeNull();
    });
});

describe("active dog hunting", () => {
    test("F3 off: dogs do not attack infantry five tiles away", () => withDogHunt(0, () => {
        const f = huntFixture(); f.step();
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([]);
    }));
    test("F3 on: two dogs claim two different infantry targets", () => withDogHunt(1, () => {
        const f = huntFixture(); f.step();
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([
            [[3], OrderType.Attack, 100], [[6], OrderType.Attack, 101],
        ]);
    }));
    test("F3 on: dogs do not chase infantry twelve tiles from their tanks", () => withDogHunt(1, () => {
        const f = huntFixture(12); f.step();
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([]);
    }));
    test("F3 production raises priority to 70 and preserves the old quota and priority 25", () => {
        const f = huntFixture();
        for (const [id, y] of [[7, 4], [8, 6], [9, 8]]) {
            f.objects.push(unit(id, "HTNK", 10, y)); f.army.addUnit(id);
        }
        withDogHunt(1, () => {
            expect(f.step()).toEqual({ type: "request", unitNameToPriority: { DOG: 70 } });
        });
        withDogHunt(0, () => {
            // Two assigned dogs already fill the old floor(5 / 2) escort quota.
            expect(f.step(12)).toEqual({ type: "noop" });
            f.mission.removeUnit(6); // Still two total dogs, but only one belongs to the escort.
            expect(f.step(24)).toEqual({ type: "request", unitNameToPriority: { DOG: 25 } });
        });
    });
});

describe("escort fallback for a vacant perimeter scout", () => {
    test("uses the nearest reachable escort against a visible engineer already near the yard", () => {
        const f = captureThreatFixture();
        f.context.game.mapApi.findPath = (_speed: unknown, from: { tile: { rx: number } }, to: unknown) =>
            from.tile.rx === 3 ? [] : [to, from];
        expect(f.step().type).toBe("noop");
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([[[6], OrderType.Attack, 100]]);
        expect(f.orders.some(order => order[0].includes(3) && order[1] === OrderType.Move)).toBe(true);
        expect(f.mission.getUnitIds()).toEqual([3, 6]);

        f.objects.splice(f.objects.indexOf(f.engineer), 1);
        f.orders.length = 0;
        f.step(12);
        expect(f.orders.some(order => order[0].includes(6) && order[1] === OrderType.Move)).toBe(true);
    });

    test("leaves normal escort orders in place with a sentinel or with a transport alone", () => {
        const defended = captureThreatFixture(true);
        defended.step();
        expect(defended.orders.every(order => order[1] !== OrderType.Attack)).toBe(true);

        const transport = captureThreatFixture();
        transport.objects.splice(transport.objects.indexOf(transport.engineer), 1, unit(101, "FV", -5, 0, "enemy"));
        transport.step();
        expect(transport.orders.every(order => order[1] !== OrderType.Attack)).toBe(true);
    });

    test("uses a local escort against a visible engineer at a capturable factory outside the yard guard", () => {
        const f = factoryCaptureThreatFixture();
        expect(f.step().type).toBe("noop");
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([[[3], OrderType.Attack, 100]]);
        expect(f.mission.getUnitIds()).toEqual([3, 6]);
    });

    test("keeps the large-column dog request while one assigned escort defends the factory", () => withDogHunt(1, () => {
        const f = factoryCaptureThreatFixture();
        f.cash(2100);
        f.objects.push(unit(7, "DOG", 20), unit(8, "DOG", 21), unit(9, "DOG", 22));
        f.mission.addUnit(7);
        for (let id = 10; id < 20; id++) {
            f.objects.push(unit(id, "HTNK", 10, id));
            f.army.addUnit(id);
        }

        expect(f.step()).toEqual({ type: "request", unitNameToPriority: { DOG: 70 } });
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([[[3], OrderType.Attack, 100]]);
        expect(f.mission.getUnitIds()).toEqual([3, 6, 7]);

        f.objects.push(unit(20, "DOG", 23));
        expect(f.step(12).type).toBe("noop");
    }));

    test("keeps escort orders for an uncapturable factory or an escort outside its local guard", () => {
        const f = factoryCaptureThreatFixture();
        f.factory.rules.capturable = false;
        f.step();
        expect(f.orders.every(order => order[1] !== OrderType.Attack)).toBe(true);

        f.factory.rules.capturable = true;
        f.nearbyDog.tile.rx = 126;
        f.objects.push({ ...f.factory, id: 92, tile: { rx: 135, ry: 86, z: 0 } });
        f.orders.length = 0;
        f.step(12);
        expect(f.orders.every(order => order[1] !== OrderType.Attack)).toBe(true);
    });

    test("prioritizes a reachable yard intruder over a closer factory intruder", () => {
        const f = factoryCaptureThreatFixture();
        f.objects.push({ ...f.engineer, id: 101, tile: { rx: 134, ry: 79, z: 0 } });
        f.step();
        expect(f.orders.filter(order => order[1] === OrderType.Attack)).toEqual([[[3], OrderType.Attack, 101]]);
    });
});
