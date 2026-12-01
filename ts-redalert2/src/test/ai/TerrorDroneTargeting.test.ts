import { expect, test } from "bun:test";
import { ArmorType } from "@/game/type/ArmorType";
import { ActionsApi, ObjectType, OrderType, Vector2, ZoneType } from "@/game/ai/thirdpartbot/builtIn/game-api";
import { MissionContext } from "@/game/ai/thirdpartbot/builtIn/bot/logic/common/context";
import { ActionBatcher } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { TerrorDroneMission } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/terrorDroneMission";

function enemy(id: number, name: string, armor: ArmorType, type = ObjectType.Vehicle) {
    return { id, name, owner: "enemy", type, zone: ZoneType.Ground, tile: { rx: 95, ry: 102, z: 4 },
        rules: { name, armor, type, harvester: name === "HARV" } };
}

function droneHunter() {
    const rally = new Vector2(72, 120);
    const drone = {
        id: 1068, name: "DRON", owner: "bot", type: ObjectType.Vehicle, zone: ZoneType.Ground,
        tile: { rx: 96, ry: 102, z: 4 }, hitPoints: 100, isIdle: true,
        rules: { name: "DRON", armor: ArmorType.Special_1, type: ObjectType.Vehicle },
        primaryWeapon: { rules: { damage: 0 }, projectileRules: { isAntiGround: true }, warheadRules: { parasite: true,
            verses: new Map([[ArmorType.Special_1, 0], [ArmorType.Heavy, 1], [ArmorType.Medium, 1], [ArmorType.None, 0]]) } },
        secondaryWeapon: { rules: { damage: 50 }, projectileRules: { isAntiGround: true },
            warheadRules: { verses: new Map([[ArmorType.Special_1, 0], [ArmorType.Heavy, 0], [ArmorType.Medium, 0], [ArmorType.None, 1]]) } },
    };
    let tick = 4407;
    let observed: ReturnType<typeof enemy>[] = [];
    const context = {
        difficulty: "brutal", player: { name: "bot", production: { getAvailableObjects: () => [] } },
        game: {
            getCurrentTick: () => tick,
            getPlayerData: () => ({ name: "bot", country: { name: "Russians" }, startLocation: rally }),
            getVisibleUnits: (_: string, side: string) => side === "enemy" ? observed.map(unit => unit.id) : [drone.id],
            getUnitData: (id: number) => id === drone.id ? drone : observed.find(unit => unit.id === id),
            getGameObjectData: (id: number) => id === drone.id ? drone : observed.find(unit => unit.id === id),
        },
        matchAwareness: { getMainRallyPoint: () => rally },
    };
    const mission = new TerrorDroneMission(() => {});
    mission.addUnit(drone.id);
    const orders: { tick: number; units: number[]; type: OrderType; target: number[] }[] = [];
    const actions = { orderUnits: (units: number[], type: OrderType, ...target: number[]) => orders.push({ tick, units, type, target }) };
    return {
        orders,
        show: (...units: ReturnType<typeof enemy>[]) => { observed = units; },
        update: (now: number, idle = true) => {
            tick = now;
            drone.isIdle = idle;
            const actionBatcher = new ActionBatcher();
            mission.onAiUpdate({ ...context, actionBatcher } as unknown as MissionContext);
            actionBatcher.resolve(actions as unknown as ActionsApi);
        },
    };
}

test("a zero-versus visible Terror Drone keeps the normal hunt instead of attacking its tile", () => {
    const f = droneHunter();
    f.show(enemy(1067, "DRON", ArmorType.Special_1));
    f.update(4407);
    f.update(4419);
    f.update(4431);
    f.update(4443);
    expect(f.orders).toEqual([
        { tick: 4407, units: [1068], type: OrderType.Move, target: [72, 120] },
        { tick: 4443, units: [1068], type: OrderType.Move, target: [72, 120] },
    ]);
});

test.each([
    ["HARV", ArmorType.Heavy, ObjectType.Vehicle],
    ["HTNK", ArmorType.Medium, ObjectType.Vehicle],
    ["SENGINEER", ArmorType.None, ObjectType.Infantry],
    ["DOG", ArmorType.None, ObjectType.Infantry],
] as const)("the mission sends a compatible %s target as an object ID", (name, armor, type) => {
    const f = droneHunter();
    f.show(enemy(1067, name, armor, type));
    f.update(4407);
    expect(f.orders).toEqual([{ tick: 4407, units: [1068], type: OrderType.Attack, target: [1067] }]);
});

test("a compatible vehicle enters the hunt at the existing cadence without reissuing a busy attack", () => {
    const f = droneHunter();
    f.show(enemy(1067, "DRON", ArmorType.Special_1));
    f.update(4407);

    const rhino = enemy(1066, "HTNK", ArmorType.Medium);
    rhino.tile = { rx: 103, ry: 105, z: 4 };
    f.show(enemy(1067, "DRON", ArmorType.Special_1), rhino);
    f.update(4418);
    f.update(4419);
    f.update(4431, false);
    f.update(4443, false);
    f.update(4455);
    expect(f.orders).toEqual([
        { tick: 4407, units: [1068], type: OrderType.Move, target: [72, 120] },
        { tick: 4419, units: [1068], type: OrderType.Attack, target: [1066] },
        { tick: 4455, units: [1068], type: OrderType.Attack, target: [1066] },
    ]);
});
