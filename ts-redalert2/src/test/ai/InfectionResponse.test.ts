import { expect, test } from "bun:test";
import { Coords } from "@/game/Coords";
import { BuildStatus } from "@/game/gameobject/Building";
import { AttackState, MovementZone, ObjectType, OrderType, SpeedType, Vector2, ZoneType } from "@/game/ai/thirdpartbot/builtIn/game-api";
import { ActionBatcher, BatchableAction } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { CombatSquad } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad";
import { InfectionResponse } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/infectionResponse";
import { VehicleRepairMission } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/vehicleRepairMission";
import { FieldArmyMission } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/fieldArmyMission";
import { MissionController } from "@/game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";

function fixture() {
    const tile = (rx: number, ry: number) => ({ rx, ry, z: 0 });
    const tank = (id: number, x: number, damage = 90): any => ({
        id, owner: "bot", name: "HTNK", type: ObjectType.Vehicle, zone: ZoneType.Ground, tile: tile(x, 10),
        hitPoints: 400, maxHitPoints: 400, canMove: true, isIdle: true, attackState: AttackState.Idle, tileElevation: 0,
        rules: { name: "HTNK", type: ObjectType.Vehicle, armor: 5, speedType: SpeedType.Track, speed: 7,
            cost: 900, isSelectableCombatant: true, primary: "120mm", movementZone: MovementZone.Normal },
        primaryWeapon: { minRange: 0, maxRange: 6, cooldownTicks: 0,
            rules: { damage, rof: 60, burst: 1, cellRangefinding: true },
            projectileRules: { isAntiGround: true },
            warheadRules: { affectsAllies: true, cellSpread: 0.3, verses: new Map([[5, 1]]) } },
    });
    const host = tank(1, 12), shooter = tank(2, 9), backup = tank(3, 16);
    host.hitPoints = 350;
    host.hasActiveParasite = true;
    const depot: any = {
        id: 40, owner: "bot", name: "NADEPT", tile: tile(14, 10),
        worldPosition: Coords.tile3dToWorld(14.5, 10.5, 0),
        buildStatus: BuildStatus.Ready, isPoweredOn: true, hitPoints: 1000,
        rules: { type: ObjectType.Building, name: "NADEPT", unitRepair: true, numberOfDocks: 1 },
    };
    const own = [host, shooter, backup];
    const enemies: any[] = [];
    const player = { name: "bot", credits: 200, startLocation: new Vector2(4, 12), power: { isLowPower: false } };
    const blocked = new Set<string>();
    const response = new InfectionResponse();
    let tick = 0;
    const here = (cell: { rx: number; ry: number }) => `${cell.rx},${cell.ry}`;
    const game: any = {
        getCurrentTick: () => tick,
        getPlayerData: () => player,
        getVisibleUnits: (_: string, side: string, filter = (_rules: unknown) => true) =>
            (side === "self" ? own : enemies).filter(object => filter(object.rules)).map(object => object.id),
        getUnitData: (id: number) => [...own, ...enemies].find(object => object.id === id),
        getGameObjectData: (id: number) => [...own, ...enemies].find(object => object.id === id),
        getBaseTickRate: () => 15,
        getGeneralRules: () => ({ repair: { repairStep: 8, repairPercent: 0.2, uRepairRate: 0.016 } }),
        getArtIni: () => ({ getSection: () => ({ getNumberArray: () => [0, 0, 0] }) }),
        rulesApi: {
            vehicleRules: new Map([["DRON", { primary: "DroneJump" }]]),
            healthDisplayConditions: { conditionYellow: 0.5 },
            getWeapon: () => ({ damage: 50, rof: 60, warhead: "parasite" }),
            getWarhead: () => ({ parasite: true, verses: new Map([[5, 1]]) }),
        },
        mapApi: {
            getTile: tile, isVisibleTile: () => true, isPassableTile: (cell: any) => !blocked.has(here(cell)),
            findPath: (_: unknown, start: { tile: ReturnType<typeof tile> }, end: typeof start, options: any) => {
                const { rx: x, ry: y } = start.tile;
                const n = Math.max(Math.abs(end.tile.rx - x), Math.abs(end.tile.ry - y));
                const nodes = Array.from({ length: n + 1 }, (_, i) => ({ tile: tile(
                    Math.round(x + (end.tile.rx - x) * i / Math.max(n, 1)),
                    Math.round(y + (end.tile.ry - y) * i / Math.max(n, 1))) }));
                return nodes.some(node => options.excludeNodes(node)) ? [] : nodes;
            },
        },
    };
    return { host, shooter, backup, depot, tank, own, enemies, player, game, blocked,
        at(t: number) { tick = t; },
        run(lastOrders: Record<number, BatchableAction> = {}) {
            const contacts = own.filter(unit => unit.type === ObjectType.Vehicle).map(unit => ({ unit, hostiles: enemies }));
            return response.plan(game, player as any, contacts, new Vector2(12, 10), lastOrders, () => true);
        } };
}

test("a nearby already-funded ready depot takes priority over a valid force attack", () => {
    const f = fixture();
    f.own.push(f.depot);
    f.host.hitPoints = f.host.maxHitPoints;
    expect(f.run().size).toBe(0); // It can be healed as soon as the first parasite hit lands.
    f.host.hitPoints = 350;
    expect([...f.run().values()]).toEqual([BatchableAction.toTargetId(1, OrderType.Dock, 40)]);
    f.blocked.add("13,10");
    expect([...f.run().values()]).toEqual([BatchableAction.toTargetId(2, OrderType.ForceAttack, 1)]);
    f.blocked.clear();
    f.player.credits = 0;
    expect(f.run().get(2)?.orderType).toBe(OrderType.ForceAttack);
    f.player.credits = 200;
    f.host.hitPoints = 50;
    expect(f.run().get(2)?.orderType).toBe(OrderType.ForceAttack);
});

test("a reachable actual repair weapon heals the host and retains its pending shot", () => {
    const f = fixture();
    f.backup.primaryWeapon.rules.damage = -50;
    const repair = BatchableAction.toTargetId(3, OrderType.Attack, 1);
    expect([...f.run().values()]).toEqual([repair]);
    f.backup.primaryWeapon.cooldownTicks = 17;
    f.backup.isFiring = true;
    expect([...f.run({ 3: repair }).values()]).toEqual([repair]);
});

test("permitted force attack uses one ready healthy tank and never guesses an unobserved infection", () => {
    const f = fixture();
    f.shooter.primaryWeapon.projectileRules.arcing = true; // Shipped 120mm Cannon projectile.
    expect([...f.run().values()]).toEqual([BatchableAction.toTargetId(2, OrderType.ForceAttack, 1)]);
    f.host.hasActiveParasite = undefined;
    expect(f.run().size).toBe(0);
    f.host.hasActiveParasite = true;
    f.shooter.primaryWeapon.warheadRules.affectsAllies = false;
    f.backup.primaryWeapon.warheadRules.affectsAllies = false;
    const fallback = f.run();
    expect(fallback.get(1)?.orderType).toBe(OrderType.Move);
    expect([...fallback.values()].every(order => order.orderType !== OrderType.ForceAttack)).toBe(true);
});

test("vehicles leave the brief egress area only when it does not interrupt real local combat", () => {
    const f = fixture();
    f.host.tile.rx = 10;
    f.host.hitPoints = 50;
    f.shooter.primaryWeapon.warheadRules.affectsAllies = false;
    f.backup.primaryWeapon.warheadRules.affectsAllies = false;
    expect(f.run().get(2)?.orderType).toBe(OrderType.Move);
    f.own.shift();
    f.at(6);
    expect(f.run().get(2)?.orderType).toBe(OrderType.Move);
    f.at(24);
    expect(f.run().size).toBe(0);

    const contact = fixture();
    contact.host.hitPoints = 50;
    contact.enemies.push({ ...contact.tank(99, 11), owner: "enemy" });
    expect(contact.run().size).toBe(0);
});

test("the real field squad cancels a stale ForceAttack when its own host is cured", () => {
    const f = fixture();
    const squad = new CombatSquad(new Vector2(12, 10), new Vector2(12, 10), 15);
    const mission: any = { getUnitIds: () => [1, 2, 3], getUnitsMatchingByRule: () => [1, 2, 3],
        getCenterOfMass: () => new Vector2(12, 10), getMaxDistanceToCenterOfMass: () => 5, getUniqueName: () => "fieldArmy" };
    const run = (difficulty = "brutal") => {
        const commands: unknown[][] = [];
        const actionBatcher = new ActionBatcher();
        squad.onAiUpdate({ game: f.game, actionBatcher, difficulty, player: { name: "bot" }, campaign: {},
            matchAwareness: { getHostilesNearPoint: () => [] } } as any, mission, () => {});
        actionBatcher.resolve({ orderUnits: (...args: unknown[]) => { commands.push(args); } } as any, f.game.mapApi);
        return commands;
    };
    expect(run()).toContainEqual([[2], OrderType.ForceAttack, 1]);
    f.at(6);
    f.host.hasActiveParasite = false;
    f.shooter.isFiring = true;
    expect(run()).toContainEqual([[2], OrderType.Stop]);
});


test("the ready repair mission publishes one actual external heal and the field squad never fires on that target", () => {
    const f = fixture();
    const medic = { ...f.tank(5, 13, -50), name: "FV" };
    medic.rules.name = "FV";
    const spare = f.tank(4, 16);
    f.own.push(medic, spare);
    f.backup.hasActiveParasite = true;
    f.backup.tile.rx = 15;
    f.backup.hitPoints = 280;
    const repair = new VehicleRepairMission(() => {});
    repair.addUnit(medic.id);
    const mission: any = { getUnitIds: () => [1, 2, 3, 4], getUnitsMatchingByRule: () => [1, 2, 3, 4],
        getCenterOfMass: () => new Vector2(12, 10), getMaxDistanceToCenterOfMass: () => 5, getUniqueName: () => "fieldArmy" };
    const squad = new CombatSquad(new Vector2(12, 10), new Vector2(12, 10), 15);
    const actionBatcher = new ActionBatcher();
    const context: any = { game: f.game, actionBatcher, difficulty: "brutal", player: { name: "bot" }, campaign: {},
        matchAwareness: { getHostilesNearPoint: () => [] } };
    repair.onAiUpdate(context);
    expect(repair.getPendingParasiteRepairTarget(context)).toBe(f.backup.id);
    squad.onAiUpdate(context, mission, () => {}, undefined, undefined, undefined, repair.getPendingParasiteRepairTarget(context));
    const orders: unknown[][] = [];
    actionBatcher.resolve({ orderUnits: (...args: unknown[]) => { orders.push(args); } } as any, f.game.mapApi);
    expect(orders).toContainEqual([[medic.id], OrderType.Attack, f.backup.id]);
    expect(orders).toContainEqual([[f.shooter.id], OrderType.ForceAttack, f.host.id]);
    expect(orders.some(order => order[1] === OrderType.ForceAttack && order[2] === f.backup.id)).toBe(false);

    const otherBatch = new ActionBatcher();
    const withoutMedic = new CombatSquad(new Vector2(12, 10), new Vector2(12, 10), 15);
    withoutMedic.onAiUpdate({ ...context, actionBatcher: otherBatch }, mission, () => {});
    const otherOrders: unknown[][] = [];
    otherBatch.resolve({ orderUnits: (...args: unknown[]) => { otherOrders.push(args); } } as any, f.game.mapApi);
    expect(otherOrders).toContainEqual([[spare.id], OrderType.ForceAttack, f.backup.id]);

    f.at(6);
    expect(repair.getPendingParasiteRepairTarget(context)).toBeUndefined();
    medic.isIdle = false;
    medic.primaryWeapon.cooldownTicks = 5;
    expect(repair.getPendingParasiteRepairTarget(context)).toBe(f.backup.id);
    f.backup.tile.rx = 22;
    expect(repair.getPendingParasiteRepairTarget(context)).toBeUndefined();
});

test("an assigned exact patient docks only at its proven timely depot and is released if its route closes", () => {
    const f = fixture();
    const unfinished = { ...f.depot, id: 41, tile: { ...f.depot.tile, rx: 13 }, buildStatus: BuildStatus.BuildUp };
    f.own.push(unfinished, f.depot);
    const repair = new VehicleRepairMission(() => {});
    repair.addUnit(f.host.id);
    const context: any = { game: f.game, difficulty: "brutal", player: { name: "bot" }, actionBatcher: new ActionBatcher() };
    repair.onAiUpdate(context);
    const orders: unknown[][] = [];
    context.actionBatcher.resolve({ orderUnits: (...args: unknown[]) => { orders.push(args); } } as any, f.game.mapApi);
    expect(orders).toEqual([[[f.host.id], OrderType.Dock, f.depot.id]]);

    f.at(6);
    f.host.isIdle = false;
    f.blocked.add("13,10");
    context.actionBatcher = new ActionBatcher();
    expect(repair.onAiUpdate(context)).toMatchObject({ type: "releaseUnits", unitIds: [f.host.id] });
    orders.length = 0;
    context.actionBatcher.resolve({ orderUnits: (...args: unknown[]) => { orders.push(args); } } as any, f.game.mapApi);
    expect(orders).toEqual([[[f.host.id], OrderType.Stop]]);
});

test("confirmed field ownership is preserved and a free repair patient can be requested", () => {
    const f = fixture();
    f.own.push(f.depot);
    const controller = new MissionController(() => {});
    const field = new FieldArmyMission(null, controller, () => {});
    const repair = new VehicleRepairMission(() => {}, controller);
    controller.addMission(repair);
    controller.addMission(field);
    field.addUnit(f.host.id);
    const context: any = { game: f.game, difficulty: "brutal", player: { name: "bot" }, actionBatcher: new ActionBatcher() };
    expect(repair.onAiUpdate(context)).toMatchObject({ type: "noop" });
    expect(field.getUnitIds()).toContain(f.host.id);
    field.removeUnit(f.host.id);
    expect(repair.onAiUpdate(context)).toMatchObject({ type: "requestSpecific", unitIds: [f.host.id], priority: 98 });
});
