import { expect, test } from "bun:test";
import { BuildStatus } from "@/game/gameobject/Building";
import { AttackState, ObjectType, OrderType, QueueStatus, SpeedType, Vector2, ZoneType } from "../../game/ai/thirdpartbot/builtIn/game-api";
import { ActionBatcher } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher";
import { MissionController } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missionController";
import { ArmoredHeistMission, defendOwnConYardAgainstHeist, isHoldingHeistBunker, markHoldingHeistBunker } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/armoredHeistMission";
import { selectAntiHeistBunkerSlamTile } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/utilityEngine";
import { runAssetMicroDirector } from "../../game/ai/thirdpartbot/builtIn/bot/logic/common/assetMicroDirector";
import { FieldArmyMission } from "../../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/fieldArmyMission";

function fixture() {
    const engineer = { id: 1, owner: "bot", name: "ENGINEER", hitPoints: 75, tile: { rx: 10, ry: 10 },
        rules: { name: "ENGINEER", type: ObjectType.Infantry, size: 1 } };
    const transport = { id: 2, owner: "bot", name: "FV", hitPoints: 200, maxHitPoints: 200, isIdle: true, passengerSlotCount: 0,
        canMove: true, zone: ZoneType.Ground, passengerSlotMax: 1, tile: { rx: 12, ry: 10, z: 0 },
        rules: { name: "FV", type: ObjectType.Vehicle, speedType: SpeedType.Wheel, sizeLimit: 1 } };
    const own = [engineer];
    const enemies: { id: number; tile?: { rx: number; ry: number }; owner?: string; primaryWeapon?: unknown;
        rules: { name: string; type: ObjectType } }[] = [];
    let target: { owner: string; hitPoints: number } | undefined;
    let targetTileVisible = true, pathAllowed = true, exitAllowed = true;
    const captures: number[] = [];
    const controller = new MissionController(() => {});
    const army = new FieldArmyMission(null, controller, () => {});
    const mission = new ArmoredHeistMission("heist-fixture",
        { targetId: 99, targetPos: new Vector2(50, 50), dropTile: new Vector2(51, 51), waypoints: [new Vector2(51, 51)], isConYard: true },
        "ENGINEER", "FV", new Vector2(10, 10), 0, id => captures.push(id), controller, () => {}, undefined, army);
    controller.addMission(army);
    controller.addMission(mission);
    mission.addUnit(engineer.id);
    let tick = 0;
    let queue = { status: QueueStatus.Idle, items: [] as { rules: { name: string; sizeLimit?: number }; quantity: number }[] };
    const tile = (rx: number, ry: number) => ({ rx, ry, z: 0 });
    const game = { getCurrentTick: () => tick,
        getUnitData: (id: number) => id === 99 ? target : [...own, ...enemies].find(unit => unit.id === id),
        getVisibleUnits: (_: string, side: string, filter = (_rules: { name: string; type: ObjectType }) => true) =>
            (side === "self" ? own : enemies).filter(unit => filter(unit.rules)).map(unit => unit.id),
        mapApi: {
            getTile: tile,
            getTilesInRect: (rect: { x: number; y: number; width: number; height: number }) =>
                Array.from({ length: rect.width * rect.height }, (_, i) =>
                    tile(rect.x + i % rect.width, rect.y + Math.floor(i / rect.width))),
            hasBridgeOnTile: () => false,
            isVisibleTile: (at: ReturnType<typeof tile>) => at.rx !== 50 || at.ry !== 50 || targetTileVisible,
            isPassableTile: (at: ReturnType<typeof tile>, speed: SpeedType) => speed !== SpeedType.Foot ||
                exitAllowed || (at.rx === transport.tile.rx && at.ry === transport.tile.ry),
            findPath: (_: SpeedType, start: { tile: ReturnType<typeof tile> }, end: { tile: ReturnType<typeof tile> }) => {
                if (!pathAllowed) return [];
                const dx = end.tile.rx - start.tile.rx, dy = end.tile.ry - start.tile.ry;
                const steps = Math.max(Math.abs(dx), Math.abs(dy));
                return Array.from({ length: steps + 1 }, (_, i) => ({
                    tile: tile(start.tile.rx + Math.sign(dx) * Math.min(steps - i, Math.abs(dx)),
                        start.tile.ry + Math.sign(dy) * Math.min(steps - i, Math.abs(dy))), onBridge: false,
                }));
            },
        },
    };
    const orders: unknown[][] = [];
    return { engineer, transport, army, mission, enemies, orders, captures,
        queued(status: QueueStatus, name?: string, sizeLimit?: number) {
            queue = { status, items: name ? [{ rules: { name, sizeLimit }, quantity: 1 }] : [] };
        },
        deliver() { own.push(transport); },
        board() {
            own.splice(own.indexOf(engineer), 1);
            mission.removeUnit(engineer.id);
            transport.passengerSlotCount = 1;
        },
        setTarget(owner?: string, visible = true) {
            target = owner ? { owner, hitPoints: 1000 } : undefined;
            targetTileVisible = visible;
        },
        blockPath() { pathAllowed = false; },
        blockExit() { exitAllowed = false; },
        step(at = 1501) {
            tick = at;
            const actionBatcher = new ActionBatcher();
            const action = mission._onAiUpdate({ difficulty: "brutal", game, actionBatcher,
                player: { name: "bot", production: { getQueueData: () => queue } } } as any);
            actionBatcher.resolve({ orderUnits: (...args: unknown[]) => orders.push(args) } as any);
            return action;
        },
    };
}

test.each([QueueStatus.Active, QueueStatus.Ready])("the preparation tail waits for its committed transport and boards after delivery", status => {
    const f = fixture();
    f.queued(status, "FV");
    expect(f.step()).toEqual({ type: "noop" });
    expect(f.mission.getState()).toBe("preparing");
    f.queued(QueueStatus.Idle);
    f.deliver();
    expect(f.step(1689)).toEqual({ type: "requestSpecific", unitIds: [f.transport.id], priority: 95 });
    f.mission.addUnit(f.transport.id);
    expect(f.step(1690)).toEqual({ type: "noop" });
    expect(f.mission.getState()).toBe("boarding");
    expect(f.orders).toContainEqual([[f.engineer.id], OrderType.EnterTransport, f.transport.id]);
});

function boardTransport() {
    const f = fixture();
    f.deliver();
    f.mission.addUnit(f.transport.id);
    f.step();
    f.board();
    f.orders.length = 0;
    return f;
}

test("a loaded transport returns when the target vanishes on arrival and keeps the passenger until unload", () => {
    const f = boardTransport();
    f.transport.tile = { rx: 52, ry: 51, z: 0 };
    f.setTarget(undefined, false);
    expect(f.step(1510)).toEqual({ type: "noop" });
    expect(f.mission.getState()).toBe("returning");
    expect(f.orders).toEqual([[[f.transport.id], OrderType.Move, 50, 49]]);

    f.orders.length = 0;
    f.setTarget("enemy");
    f.transport.tile = { rx: 12, ry: 10, z: 0 };
    expect(f.step(1540)).toEqual({ type: "noop" });
    expect(f.orders).toEqual([[[f.transport.id], OrderType.DeploySelected]]);
    f.transport.passengerSlotCount = 0;
    expect(f.step(1542)).toEqual({ type: "disband", reason: "target-missing-on-arrival" });
});

test("loss of the target during an unload cancels the old order if no safe return is available", () => {
    const f = boardTransport();
    f.transport.tile = { rx: 51, ry: 51, z: 0 };
    f.setTarget("enemy");
    f.step(1510);
    expect(f.orders).toEqual([[[f.transport.id], OrderType.DeploySelected]]);

    f.orders.length = 0;
    f.transport.isIdle = false;
    f.setTarget();
    f.blockPath();
    expect(f.step(1512)).toEqual({ type: "noop" });
    expect(f.mission.getState()).toBe("returning");
    expect(f.orders).toEqual([[[f.transport.id], OrderType.Stop]]);
    expect(f.mission.getUnitIds()).toEqual([f.transport.id]);
    expect(f.transport.passengerSlotCount).toBe(1);
});

test.each(["hostile rifle", "blocked foot exit"])("a loaded transport keeps its passenger at an unsafe home with a %s", reason => {
    const f = boardTransport();
    if (reason === "hostile rifle") {
        f.enemies.push({ id: 3, owner: "enemy", tile: { rx: 15, ry: 10 },
            rules: { name: "E1", type: ObjectType.Infantry },
            primaryWeapon: { maxRange: 4, rules: { damage: 15 }, projectileRules: { isAntiGround: true } } });
    } else f.blockExit();
    f.blockPath();
    expect(f.step(3601)).toEqual({ type: "noop" });
    expect(f.step(3631)).toEqual({ type: "noop" });
    expect(f.orders).toEqual([]);
    expect(f.mission.getUnitIds()).toEqual([f.transport.id]);
    expect(f.transport.passengerSlotCount).toBe(1);
    expect(f.step(4501)).toEqual({ type: "disband", reason: "heist-timeout" });
    expect(f.orders).toEqual([]);
    expect(f.transport.passengerSlotCount).toBe(1);
});

test("a destroyed transport ends recovery without another order", () => {
    const f = boardTransport();
    f.blockExit();
    expect(f.step(3601)).toEqual({ type: "noop" });
    f.orders.length = 0;
    f.transport.hitPoints = 0;
    expect(f.step(3602)).toEqual({ type: "disband", reason: "heist-timeout" });
    expect(f.orders).toEqual([]);
});

test("an externally captured target registers once and releases a loaded transport only after recovery", () => {
    const f = boardTransport();
    f.setTarget("bot");
    expect(f.step(1510)).toEqual({ type: "noop" });
    expect(f.orders).toEqual([[[f.transport.id], OrderType.DeploySelected]]);
    expect(f.step(1512)).toEqual({ type: "noop" });
    expect(f.orders).toHaveLength(1);
    expect(f.step(1540)).toEqual({ type: "noop" });
    expect(f.orders).toHaveLength(2);
    expect(f.captures).toEqual([99]);
    f.transport.passengerSlotCount = 0;
    expect(f.step(1542)).toEqual({ type: "disband", reason: "captured" });

    const unloaded = fixture();
    unloaded.setTarget("bot");
    expect(unloaded.step()).toEqual({ type: "disband", reason: "captured" });
    expect(unloaded.captures).toEqual([99]);
});

test("an empty transport already assigned when the preparation deadline passes can board immediately", () => {
    const f = fixture();
    f.deliver();
    f.mission.addUnit(f.transport.id);
    expect(f.step()).toEqual({ type: "noop" });
    expect(f.orders).toContainEqual([[f.engineer.id], OrderType.EnterTransport, f.transport.id]);
});

test("an unstarted, replaced or paused transport order does not extend preparation", () => {
    expect(fixture().step()).toEqual({ type: "disband", reason: "prepare-timeout" });
    const f = fixture();
    f.queued(QueueStatus.Active, "FV");
    expect(f.step()).toEqual({ type: "noop" });
    f.queued(QueueStatus.Active, "MTNK");
    expect(f.step(1502)).toEqual({ type: "disband", reason: "prepare-timeout" });

    const paused = fixture();
    paused.queued(QueueStatus.OnHold, "FV");
    expect(paused.step()).toEqual({ type: "disband", reason: "prepare-timeout" });
});

test("the preparation tail leaves ordinary anti-air available", () => {
    const f = fixture();
    f.deliver();
    f.army.addUnit(f.transport.id);
    expect(f.step()).toEqual({ type: "disband", reason: "prepare-timeout" });
    expect(f.army.getUnitIds()).toEqual([f.transport.id]);

    const airRaid = fixture();
    airRaid.deliver();
    airRaid.enemies.push({ id: 3, rules: { name: "JUMPJET", type: ObjectType.Infantry } });
    expect(airRaid.step()).toEqual({ type: "disband", reason: "prepare-timeout" });
});

test("the preparation tail cannot claim an occupied vehicle", () => {
    const f = fixture();
    f.deliver();
    f.transport.passengerSlotCount = 1;
    expect(f.step()).toEqual({ type: "disband", reason: "prepare-timeout" });
});

test("actual capacity and the size limit guard committed transports and direct boarding", () => {
    const committed = fixture();
    committed.queued(QueueStatus.Active, "FV", 0);
    expect(committed.step()).toEqual({ type: "disband", reason: "prepare-timeout" });

    const assigned = fixture();
    assigned.deliver();
    assigned.mission.addUnit(assigned.transport.id);
    assigned.step(1490);
    assigned.orders.length = 0;
    assigned.transport.passengerSlotMax = 0;
    expect(assigned.step(1492)).toEqual({ type: "disband", reason: "transport-unavailable" });
    expect(assigned.orders).toEqual([]);
});

test("the preparation tail ends for a dead engineer or a reached mission deadline", () => {
    const f = fixture();
    f.queued(QueueStatus.Active, "FV");
    expect(f.step()).toEqual({ type: "noop" });
    f.engineer.hitPoints = 0;
    expect(f.step(1502)).toEqual({ type: "disband", reason: "prepare-timeout" });

    const expired = fixture();
    expired.queued(QueueStatus.Active, "FV");
    expect(expired.step(2100)).toEqual({ type: "noop" });
    expect(expired.step(2101)).toEqual({ type: "disband", reason: "prepare-timeout" });
    expect(expired.step(3601)).toEqual({ type: "disband", reason: "heist-timeout" });
});

test.each(["ENGINEER", "SENGINEER"])("V6 pocket defense recognizes a visible grounded %s through its actual engineer rule", name => {
    let spotted = false;
    const yard = { id: 1, name: "GACNST", tile: { rx: 20, ry: 20 }, owner: "bot", foundation: { width: 3, height: 3 },
        rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true, baseNormal: true } };
    const engineer = { id: 2, name, tile: { rx: 25, ry: 21 }, owner: "enemy", zone: ZoneType.Ground,
        rules: { name, type: ObjectType.Infantry, engineer: true, isSelectableCombatant: false } };
    const game = {
        getCurrentTick: () => 2000,
        getVisibleUnits: (_name: string, side: string, filter: (rules: any) => boolean) =>
            (side === "self" ? [yard] : spotted ? [engineer] : []).filter(u => filter(u.rules)).map(u => u.id),
        getUnitData: (id: number) => id === yard.id ? yard : engineer,
        getBuildingPlacementData: () => ({ foundation: { width: 1, height: 1 } }),
        mapApi: { getTilesInRect: (rect: { x: number; y: number; width: number; height: number }) =>
            Array.from({ length: rect.width * rect.height }, (_, i) =>
                ({ id: `${rect.x + i % rect.width},${rect.y + Math.floor(i / rect.width)}`,
                    rx: rect.x + i % rect.width, ry: rect.y + Math.floor(i / rect.width) })) },
        canPlaceBuilding: () => true,
    } as any;
    const rules = { name: "GAPILL", type: ObjectType.Building, adjacent: 4 } as any;
    const orders: unknown[][] = [];
    const context = { difficulty: "brutal", game, player: { name: "bot", actions: {
        orderUnits: (...args: unknown[]) => orders.push(args),
    } } } as any;
    markHoldingHeistBunker(game, "bot", 2600);
    expect(isHoldingHeistBunker(game, "bot", rules.name)).toBe(true);
    expect(selectAntiHeistBunkerSlamTile(game, { name: "bot" } as any, rules)).toBeUndefined();

    spotted = true;
    engineer.zone = ZoneType.Air;
    expect(isHoldingHeistBunker(game, "bot", rules.name)).toBe(true);
    expect(selectAntiHeistBunkerSlamTile(game, { name: "bot" } as any, rules)).toBeUndefined();
    defendOwnConYardAgainstHeist(context);
    expect(orders).toEqual([]);

    engineer.zone = ZoneType.Ground;
    expect(isHoldingHeistBunker(game, "bot", rules.name)).toBe(false);
    expect(selectAntiHeistBunkerSlamTile(game, { name: "bot" } as any, rules)).toBeDefined();
    defendOwnConYardAgainstHeist(context);
    expect(orders[0]?.slice(0, 2)).toEqual([[yard.id], OrderType.Move]);
});

function yardDefenseFixture(rx = 55, ry = 98) {
    const yard = {
        id: 1, name: "GACNST", owner: "bot", tile: { rx: 56, ry: 97, z: 4 }, hitPoints: 927,
        buildStatus: BuildStatus.Ready, foundation: { width: 4, height: 4 },
        rules: { name: "GACNST", type: ObjectType.Building, constructionYard: true, capturable: true },
    };
    const bunker = {
        id: 2, name: "GAPILL", owner: "bot", tile: { rx: 53, ry: 97, z: 4 }, hitPoints: 400,
        buildStatus: BuildStatus.Ready, attackState: AttackState.PrepareToFire,
        primaryWeapon: { cooldownTicks: 24 }, rules: { name: "GAPILL", type: ObjectType.Building },
    };
    const factory = {
        id: 3, name: "GAWEAP", owner: "bot", tile: { rx: 62, ry: 103, z: 4 }, hitPoints: 1000,
        rules: { name: "GAWEAP", type: ObjectType.Building, weaponsFactory: true },
    };
    const engineer = {
        id: 4, name: "SENGINEER", owner: "enemy", tile: { rx, ry, z: 4 }, zone: ZoneType.Ground, onBridge: false,
        rules: { name: "SENGINEER", type: ObjectType.Infantry, engineer: true, isSelectableCombatant: false },
    };
    let visible = true;
    let tick = 8280;
    const own = [yard, bunker, factory];
    const game = {
        getCurrentTick: () => tick,
        getPlayerData: () => ({ credits: 424 }),
        getVisibleUnits: (_name: string, side: string, filter: (rules: unknown) => boolean) =>
            (side === "self" ? own : visible ? [engineer] : []).filter(unit => filter(unit.rules)).map(unit => unit.id),
        getUnitData: (id: number) => [...own, engineer].find(unit => unit.id === id),
    };
    const orders: unknown[][] = [];
    const context = { difficulty: "brutal", game, player: { name: "bot", actions: {
        orderUnits: (...args: unknown[]) => orders.push(args),
    } } } as any;
    return { yard, factory, engineer, orders, hide() { visible = false; }, step(at = 8280) {
        tick = at;
        runAssetMicroDirector(context, () => {});
    } };
}

test("the yard packs when a visible engineer is adjacent even with a nearby bunker on cooldown", () => {
    const f = yardDefenseFixture();
    f.step();
    expect(f.orders).toEqual([[[f.yard.id], OrderType.Move, f.factory.tile.rx, f.factory.tile.ry]]);

    f.yard.buildStatus = BuildStatus.BuildDown;
    f.step(8286);
    expect(f.orders).toHaveLength(1);
});

test("a covered yard still stands with an engineer outside footprint adjacency", () => {
    const f = yardDefenseFixture(54, 98);
    f.step();
    expect(f.orders).toEqual([]);
});

test("the proximity override requires a visible ground approach on the yard's level", () => {
    const hidden = yardDefenseFixture();
    hidden.hide();
    hidden.step();
    expect(hidden.orders).toEqual([]);

    const bridge = yardDefenseFixture();
    bridge.engineer.onBridge = true;
    bridge.step();
    expect(bridge.orders).toEqual([]);

    const cliff = yardDefenseFixture();
    cliff.engineer.tile.z++;
    cliff.step();
    expect(cliff.orders).toEqual([]);
});
