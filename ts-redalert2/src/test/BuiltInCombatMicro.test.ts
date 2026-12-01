import { describe, expect, test } from 'bun:test';
import { AttackState, MovementZone, ObjectType, OrderType, StanceType, Vector2, ZoneType } from '../game/ai/thirdpartbot/builtIn/game-api';
import type { MapApi } from '../game/ai/thirdpartbot/builtIn/game-api';
import type { UnitData } from '../game/api/interface/UnitData';
import { SpeedType } from '../game/type/SpeedType';
import { ActionBatcher, BatchableAction } from '../game/ai/thirdpartbot/builtIn/bot/logic/mission/actionBatcher';
import { CombatSquad } from '../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/combatSquad';
import { DefenceMissionFactory } from '../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/defenceMission';
import { getAttackWeight } from '../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/common';
import { chooseTacticalTarget, getCombatWeapon, getTacticalRetreatPoint } from '../game/ai/thirdpartbot/builtIn/bot/logic/mission/missions/squads/tacticalTargeting';

function weapon(damage = 40, range = 6, aa = false, ag = true) {
    return {
        rules: { damage, burst: 1, rof: 30 },
        projectileRules: { isAntiAir: aa, isAntiGround: ag },
        warheadRules: { verses: new Map([[0, 1], [1, 1]]) },
        maxRange: range, minRange: 0, cooldownTicks: 0,
    };
}

function unit(id: number, x = 0, extra: Partial<UnitData> = {}): UnitData {
    return {
        id, name: 'MTNK', type: ObjectType.Vehicle as any, owner: 'enemy',
        tile: { rx: x, ry: 0 }, rules: { armor: 0, speedType: SpeedType.Track, isSelectableCombatant: true, movementZone: MovementZone.Normal },
        hitPoints: 200, maxHitPoints: 200, primaryWeapon: weapon(),
        canMove: true, isIdle: false, zone: ZoneType.Ground, attackState: AttackState.Idle as any,
        ...extra,
    } as UnitData;
}

describe('built-in combat target selection', () => {
    test('secondary anti-air weapons can engage aircraft, while ground-only weapons cannot', () => {
        const plane = unit(2, 3, { zone: ZoneType.Air });
        const tank = unit(1);
        expect(getAttackWeight(tank, plane)).toBeNull();
        tank.secondaryWeapon = weapon(30, 8, true, false);
        expect(getAttackWeight(tank, plane)).not.toBeNull();
        expect(getCombatWeapon(tank, plane)?.weapon).toBe(tank.secondaryWeapon);
    });

    test('air-only weapons cannot target buildings with undefined zone or waterborne units', () => {
        const aa = unit(1, 0, { primaryWeapon: weapon(30, 8, true, false) });
        expect(getAttackWeight(aa, unit(2, 4, { type: ObjectType.Building as any, zone: undefined }))).toBeNull();
        expect(getAttackWeight(aa, unit(3, 4, { zone: ZoneType.Water }))).toBeNull();
    });

    test('ignores armor immunity, dead/warped targets and healing weapons', () => {
        const tank = unit(1);
        tank.primaryWeapon.warheadRules.verses.set(1, 0);
        expect(getCombatWeapon(tank, unit(2, 3, { rules: { armor: 1 } }))).toBeNull();
        expect(getCombatWeapon(tank, unit(2, 3, { hitPoints: 0 }))).toBeNull();
        expect(getCombatWeapon(tank, unit(2, 3, { isWarpedOut: true }))).toBeNull();
        expect(getCombatWeapon(unit(1, 0, { primaryWeapon: weapon(-50) }), unit(2))).toBeNull();
    });

    test('finishes a wounded armed enemy before an equally near healthy one', () => {
        const tank = unit(1);
        const wounded = unit(2, 4, { hitPoints: 30 });
        const healthy = unit(3, 4);
        expect(chooseTacticalTarget(tank, [healthy, wounded], new Map())?.id).toBe(wounded.id);
    });

    test('matches weapon armor effectiveness instead of always attacking the closest enemy', () => {
        const tank = unit(1);
        tank.primaryWeapon.warheadRules.verses.set(1, 0.1);
        const ineffective = unit(2, 3, { rules: { armor: 1 } });
        const effective = unit(3, 4);
        expect(chooseTacticalTarget(tank, [ineffective, effective], new Map())?.id).toBe(effective.id);
    });

    test('reserves enough fire to finish a target, then spreads excess volleys', () => {
        const tank = unit(1);
        const wounded = unit(2, 4, { hitPoints: 30 });
        const healthy = unit(3, 4);
        const reserved = new Map<number, number>([[wounded.id, 40]]);
        expect(chooseTacticalTarget(tank, [wounded, healthy], reserved)?.id).toBe(healthy.id);
        expect(chooseTacticalTarget(tank, [healthy], reserved)?.id).toBe(healthy.id);
    });

    test('preserves a firing burst and breaks ties by ID regardless of query order', () => {
        const a = unit(2, 4);
        const b = unit(3, 4);
        expect(chooseTacticalTarget(unit(1), [b, a], new Map())?.id).toBe(a.id);
        expect(chooseTacticalTarget(unit(1), [a, b], new Map())?.id).toBe(a.id);
        const firing = unit(1, 0, { attackState: AttackState.Firing as any });
        expect(chooseTacticalTarget(firing, [unit(4, 3, { hitPoints: 1 }), b], new Map(), b.id)?.id).toBe(b.id);
    });
});

describe('brutal survival micro', () => {
    const passableMap = { getTile: (rx: number, ry: number) => ({ rx, ry }), isPassableTile: () => true } as any;
    test('kites only with a range advantage and a known cooldown', () => {
        const ranged = unit(1, 5, { primaryWeapon: weapon(40, 8) });
        const closeEnemy = unit(2, 1, { primaryWeapon: weapon(40, 5) });
        expect(getTacticalRetreatPoint(ranged, [closeEnemy], passableMap)).toBeNull();
        ranged.primaryWeapon.cooldownTicks = 15;
        expect(getTacticalRetreatPoint(ranged, [closeEnemy], passableMap)?.x).toBeGreaterThan(ranged.tile.rx);
        ranged.attackState = AttackState.Firing as any;
        expect(getTacticalRetreatPoint(ranged, [closeEnemy], passableMap)).toBeNull();
    });

    test('pulls injured units away from threats without retreating from harmless targets', () => {
        const injured = unit(1, 5, { hitPoints: 40 });
        expect(getTacticalRetreatPoint(injured, [unit(2, 1)], passableMap)?.x).toBe(8);
        expect(getTacticalRetreatPoint(injured, [unit(2, 1, { primaryWeapon: undefined })], passableMap)).toBeNull();
        expect(getTacticalRetreatPoint(injured, [unit(2, 20)], passableMap)).toBeNull();
        expect(getTacticalRetreatPoint({ ...injured, canMove: false }, [unit(2, 1)], passableMap)).toBeNull();
    });

    test('rejects blocked and off-map retreats', () => {
        const injured = unit(1, 5, { hitPoints: 40 });
        expect(getTacticalRetreatPoint(injured, [unit(2, 1)], { ...passableMap, getTile: () => undefined })).toBeNull();
        expect(getTacticalRetreatPoint(injured, [unit(2, 1)], { ...passableMap, isPassableTile: () => false })).toBeNull();
    });

    test('pulls crushable infantry away from nearby heavy tanks with crusher capability', () => {
        const infantry = unit(1, 5, { type: ObjectType.Infantry as any, rules: { crushable: true, speedType: SpeedType.Foot, isSelectableCombatant: true, movementZone: MovementZone.Infantry } as any });
        const tank = unit(2, 4, { rules: { crusher: true, speedType: SpeedType.Track, isSelectableCombatant: true, movementZone: MovementZone.Normal } as any });
        expect(getTacticalRetreatPoint(infantry, [tank], passableMap)?.x).toBe(8);
    });
});

describe('command preservation', () => {
    test('deduplicates identical coordinates and retains nonce changes', () => {
        const point = new Vector2(3, 4);
        const action = BatchableAction.toPoint(1, OrderType.Move, point);
        expect(action.isSameAs(BatchableAction.toPoint(1, OrderType.Move, new Vector2(3, 4)))).toBe(true);
        expect(action.isSameAs(BatchableAction.toPoint(1, OrderType.Move, new Vector2(3, 4), 1))).toBe(false);
        point.x = 20;
        expect(action.point?.x).toBe(3);
    });

    test('target ID zero is sent as a targeted order', () => {
        const batcher = new ActionBatcher();
        const orders: any[][] = [];
        batcher.push(BatchableAction.toTargetId(1, OrderType.Attack, 0));
        batcher.resolve({ orderUnits: (...args: any[]) => orders.push(args) } as any);
        expect(orders).toEqual([[[1], OrderType.Attack, 0]]);
    });
});

function squadHarness(difficulty: 'normal' | 'brutal', friendly: UnitData[], enemies: UnitData[],
    mapApi: Partial<MapApi> = { getTile: () => ({}), isPassableTile: () => true }) {
    let tick = 0;
    const orders: any[][] = [];
    const mission = {
        getUnitIds: () => friendly.map(unit => unit.id),
        getUnitsMatchingByRule: (_: unknown, filter: (rules: any) => boolean) => friendly.filter(unit => filter(unit.rules)).map(unit => unit.id),
        getCenterOfMass: () => new Vector2(10, 0), getMaxDistanceToCenterOfMass: () => 10, getUniqueName: () => 'test',
    };
    const context = {
        difficulty, player: { name: 'bot' },
        game: { getCurrentTick: () => tick, getPlayerData: () => ({ startLocation: new Vector2() }),
            getUnitData: (id: number) => friendly.find(unit => unit.id === id) ?? enemies.find(unit => unit.id === id), mapApi },
        matchAwareness: { getHostilesNearPoint: (x: number, y: number, range: number) => enemies.filter(unit =>
            new Vector2(unit.tile.rx, unit.tile.ry).distanceTo(new Vector2(x, y)) <= range).map(unit => ({ unitId: unit.id })) },
    };
    const squad = new CombatSquad(new Vector2(), new Vector2(40, 0), 10);
    return {
        orders,
        step(nextTick: number) {
            tick = nextTick;
            const actionBatcher = new ActionBatcher();
            squad.onAiUpdate({ ...context, actionBatcher } as any, mission as any, () => {});
            actionBatcher.resolve({ orderUnits: (...args: any[]) => orders.push(args) } as any);
        },
    };
}

function giCrushHarness(difficulty: 'normal' | 'brutal' = 'brutal') {
    const groundTile = (rx: number, ry: number) => ({ rx, ry, z: 4 });
    const gi = unit(1, 37, {
        name: 'E1', owner: 'bot', type: ObjectType.Infantry as any, tile: groundTile(37, 77), onBridge: false,
        stance: StanceType.None as any, isFiring: false,
        rules: { armor: 0, crushable: true, deployFire: true, deployFireWeapon: 1, speedType: SpeedType.Foot,
            movementZone: MovementZone.Infantry, isSelectableCombatant: true },
        primaryWeapon: weapon(15, 4), secondaryWeapon: weapon(25, 5),
    });
    const rhino = {
        id: 2, name: 'HTNK', owner: 'enemy', type: ObjectType.Vehicle as any, tile: groundTile(40, 72),
        zone: ZoneType.Ground, onBridge: false,
        rules: { type: ObjectType.Vehicle, armor: 0, name: 'HTNK', crusher: true, primary: '120mm',
            speedType: SpeedType.Track, movementZone: MovementZone.Normal, isSelectableCombatant: true },
    } as UnitData;
    const enemies = [rhino];
    const harness = squadHarness(difficulty, [gi], enemies, {
        getTile: groundTile,
        isVisibleTile: () => true,
        hasBridgeOnTile: () => false,
        isPassableTile: () => true,
        findPath: (speed, start, end) => speed === SpeedType.Foot && !start.onBridge && !end.onBridge &&
            Math.max(Math.abs(start.tile.rx - end.tile.rx), Math.abs(start.tile.ry - end.tile.ry)) === 1
            ? [end, start] : [],
    });
    return {
        ...harness, gi, rhino, enemies, groundTile,
        closeRhino() {
            gi.tile = groundTile(37, 76);
            rhino.tile = groundTile(39, 73);
        },
    };
}

test('a standing brutal GI sidesteps a visibly closing Rhino and holds the move for twelve ticks', () => {
    const harness = giCrushHarness();
    harness.step(0);
    expect(harness.orders).toEqual([[[1], OrderType.Attack, 2]]);

    harness.closeRhino();
    harness.step(6);
    expect(harness.orders).toHaveLength(2);
    const [ids, order, x, y] = harness.orders[1];
    expect([ids, order]).toEqual([[1], OrderType.Move]);
    expect(Math.max(Math.abs(x - 37), Math.abs(y - 76))).toBe(1);
    expect(Math.abs((x - 39) + (y - 73))).toBeGreaterThan(1);

    harness.step(12);
    expect(harness.orders).toHaveLength(2);
    harness.gi.tile = harness.groundTile(x, y);
    harness.step(18);
    expect(harness.orders).toHaveLength(3);
    expect(harness.orders[2].slice(0, 2)).toEqual([[1], OrderType.DeploySelected]);
});

test.each(['firing', 'deployed', 'normal', 'reshrouded'] as const)('GI sidestep preserves ordinary behavior when %s', control => {
    const harness = giCrushHarness(control === 'normal' ? 'normal' : 'brutal');
    harness.step(0);
    if (control === 'normal') harness.step(10);
    if (control === 'reshrouded') {
        harness.enemies.length = 0;
        harness.step(6);
        harness.enemies.push(harness.rhino);
    }
    if (control === 'firing') {
        harness.gi.attackState = AttackState.Firing as any;
        harness.gi.isFiring = true;
    }
    if (control === 'deployed') {
        harness.gi.stance = StanceType.Deployed as any;
        harness.gi.canMove = false;
    }
    harness.orders.length = 0;
    harness.closeRhino();
    harness.step(control === 'normal' ? 20 : control === 'reshrouded' ? 12 : 6);

    const expected = control === 'normal' || control === 'reshrouded' ? [[[1], OrderType.DeploySelected]] : [];
    expect(harness.orders.map(order => order.slice(0, 2))).toEqual(expected);
});

test.each([['HTK', 'HTNK'], ['FV', 'MTNK']])('%s escorts the %s even when another anti-air vehicle is closer', (escortName, tankName) => {
    const harness = squadHarness('brutal', [
        unit(1, 0, { name: escortName }),
        unit(2, 4, { name: escortName }),
        unit(3, 18, { name: tankName }),
    ], []);
    harness.step(0);
    expect(harness.orders).toContainEqual([[1, 2], OrderType.Move, 15, 0]);
});

test('mobile anti-air retains the eligible escort fallback when the core tank cannot provide an anchor', () => {
    const harness = squadHarness('brutal', [
        unit(1, 0, { name: 'HTK' }),
        unit(2, 6, { name: 'HTK' }),
        unit(3, 18, { name: 'HTNK', primaryWeapon: undefined }),
    ], []);
    harness.step(0);
    expect(harness.orders).toContainEqual([[1], OrderType.Move, 3, 0]);
});

test('missile artillery keeps the closest eligible escort regardless of chassis', () => {
    const launcherWeapon = weapon(40, 10);
    const harness = squadHarness('brutal', [
        unit(1, 0, { name: 'V3', primaryWeapon: { ...launcherWeapon, rules: { ...launcherWeapon.rules, spawner: 'V3ROCKET' } } }),
        unit(2, 6, { name: 'HTK' }),
        unit(3, 18, { name: 'HTNK' }),
    ], []);
    harness.step(0);
    expect(harness.orders).toContainEqual([[1], OrderType.Move, 3, 0]);
});

test('mobile anti-air attacks a target in range instead of following its escort anchor', () => {
    const harness = squadHarness('brutal', [
        unit(1, 0, { name: 'HTK', secondaryWeapon: weapon(30, 8, true, false) }),
        unit(2, 18, { name: 'HTNK' }),
    ], [unit(3, 4, { name: 'JUMPJET', zone: ZoneType.Air })]);
    harness.step(0);
    expect(harness.orders).toContainEqual([[1], OrderType.Attack, 3]);
});

test('brutal squads cover their flanks and do not repeatedly reset active attacks', () => {
    const harness = squadHarness('brutal', [unit(1, 0), unit(2, 20)], [unit(3, 24)]);
    harness.step(0);
    harness.step(6);
    expect(harness.orders).toContainEqual([[2], OrderType.Attack, 3]);
    const count = harness.orders.length;
    harness.step(12);
    expect(harness.orders.length).toBe(count);
});

test('normal squads never issue an impossible attack against the only airborne target', () => {
    const harness = squadHarness('normal', [unit(1, 0)], [unit(3, 4, { zone: ZoneType.Air })]);
    harness.step(0);
    harness.step(10);
    expect(harness.orders.some(order => order[1] === OrderType.Attack)).toBe(false);
    expect(harness.orders.some(order => order[1] === OrderType.AttackMove)).toBe(true);
});

test('brutal micro preserves autonomous AttackMove fire until the firing sequence completes', () => {
    const tank = unit(1, 0);
    const enemy = unit(2, 50);
    const harness = squadHarness('brutal', [tank], [enemy]);
    harness.step(0);
    harness.step(6);
    expect(harness.orders[0][1]).toBe(OrderType.AttackMove);
    enemy.tile.rx = 4;
    let tick = 12;
    for (const state of [AttackState.PrepareToFire, AttackState.FireUp, AttackState.Firing]) {
        tank.attackState = state as any;
        harness.step(tick);
        tick += 6;
        expect(harness.orders).toHaveLength(1);
    }
    tank.attackState = AttackState.Idle as any;
    harness.step(tick);
    expect(harness.orders[1]).toEqual([[1], OrderType.Attack, 2]);
});

test.each(['in range', 'firing'] as const)('brutal tank formation stops assigning lateral slots with its lead tank %s', contact => {
    const lead = unit(4, 20);
    const friendly = [unit(1, 17), unit(2, 18), unit(3, 19), lead];
    const enemy = unit(5, 30);
    const harness = squadHarness('brutal', friendly, [enemy]);
    harness.step(0);
    expect(harness.orders).toEqual([
        [[1], OrderType.AttackMove, 25, -3],
        [[2], OrderType.AttackMove, 25, -1],
        [[3], OrderType.AttackMove, 25, 1],
        [[4], OrderType.AttackMove, 25, 3],
    ]);

    harness.orders.length = 0;
    if (contact === 'in range') lead.tile.rx = 25;
    else lead.isFiring = true;
    harness.step(12);
    expect(harness.orders).toEqual([[
        contact === 'in range' ? [1, 2, 3, 4] : [1, 2, 3], OrderType.Attack, enemy.id,
    ]]);
});

test('an interrupted idle attack retries after 30 ticks while live orders remain deduplicated', () => {
    const harness = squadHarness('brutal', [unit(1, 0, { isIdle: true })], [unit(2, 4)]);
    harness.step(0);
    harness.step(6);
    harness.step(12);
    expect(harness.orders).toHaveLength(1);
    harness.step(36);
    expect(harness.orders).toHaveLength(2);
    expect(harness.orders[1]).toEqual(harness.orders[0]);
});

test('retreat uses a move command and holds it long enough to avoid attack/move oscillation', () => {
    const injured = unit(1, 5, { hitPoints: 40 });
    const harness = squadHarness('brutal', [injured], [unit(2, 1)]);
    harness.step(0);
    expect(harness.orders).toEqual([[[1], OrderType.Move, 8, 0]]);
    // The retreat is still active even if the next update would prefer an attack.
    injured.hitPoints = 200;
    harness.step(6);
    expect(harness.orders).toHaveLength(1);
    harness.step(12);
    expect(harness.orders[1]).toEqual([[1], OrderType.Attack, 2]);
});

test('brutal defense responds to a refinery raid outside the original conyard defense zone', () => {
    const refinery = unit(1, 20, { rules: { refinery: true } });
    const raider = unit(2, 30);
    function missionsFor(difficulty: 'normal' | 'brutal') {
        const missions: unknown[] = [];
        const context = {
            difficulty, player: { name: 'bot' },
            game: { getCurrentTick: () => 30,
                getVisibleUnits: (_name: string, _side: string, filter: (rules: any) => boolean) => filter(refinery.rules) ? [refinery.id] : [],
                getGameObjectData: () => refinery, getUnitData: () => raider },
            matchAwareness: { getMainRallyPoint: () => new Vector2(),
                getHostilesNearPoint2d: (point: Vector2, radius: number) =>
                    point.distanceTo(new Vector2(raider.tile.rx, raider.tile.ry)) <= radius ? [{ unitId: raider.id }] : [] },
        };
        new DefenceMissionFactory().maybeCreateMissions(context as any, { addMission: (mission: unknown) => missions.push(mission) } as any, () => {});
        return missions;
    }
    expect(missionsFor('normal')).toHaveLength(0);
    expect(missionsFor('brutal')).toHaveLength(1);
});
