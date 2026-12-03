import { expect, test } from 'bun:test';
import { ObjectType } from '@/engine/type/ObjectType';
import { Alliances } from '@/game/Alliances';
import { Country } from '@/game/Country';
import { Game } from '@/game/Game';
import { Player } from '@/game/Player';
import { PlayerList } from '@/game/PlayerList';
import { SuperWeapon, SuperWeaponStatus } from '@/game/SuperWeapon';
import { World } from '@/game/World';
import { EventType } from '@/game/event/EventType';
import { Building, BuildStatus } from '@/game/gameobject/Building';
import { GameObject } from '@/game/gameobject/GameObject';
import { AutoRepairTrait } from '@/game/gameobject/trait/AutoRepairTrait';
import { FactoryTrait } from '@/game/gameobject/trait/FactoryTrait';
import { HealthTrait } from '@/game/gameobject/trait/HealthTrait';
import { SuperWeaponTrait } from '@/game/gameobject/trait/SuperWeaponTrait';
import { TemporalTrait } from '@/game/gameobject/trait/TemporalTrait';
import { WarpedOutTrait } from '@/game/gameobject/trait/WarpedOutTrait';
import { NotifyHealthChange } from '@/game/gameobject/trait/interface/NotifyHealthChange';
import { NotifyWarpChange } from '@/game/gameobject/trait/interface/NotifyWarpChange';
import { Production } from '@/game/player/production/Production';
import { ProductionQueue, QueueType } from '@/game/player/production/ProductionQueue';
import { PowerTrait as PlayerPowerTrait } from '@/game/player/trait/PowerTrait';
import { RadarTrait as PlayerRadarTrait } from '@/game/player/trait/RadarTrait';
import { SuperWeaponsTrait as PlayerSuperWeaponsTrait } from '@/game/player/trait/SuperWeaponsTrait';
import { FactoryType, TechnoRules } from '@/game/rules/TechnoRules';
import { PowerTrait } from '@/game/trait/PowerTrait';
import { ProductionTrait } from '@/game/trait/ProductionTrait';
import { RadarTrait } from '@/game/trait/RadarTrait';
import { SuperWeaponsTrait } from '@/game/trait/SuperWeaponsTrait';
import { NotifyWarpChange as NotifyWorldWarpChange } from '@/game/trait/interface/NotifyWarpChange';
import { NotifyTick } from '@/game/trait/interface/NotifyTick';
import { BoxedVar } from '@/util/BoxedVar';

function createPowerGrid() {
    const world = new World();
    const players = new PlayerList();
    const country = new Country({
        id: 'Russians', side: 'Nod', name: 'Russians', multiplay: true, multiplayPassive: false,
        veteranAircraft: [], veteranInfantry: [], veteranUnits: [], getCountry() { return this; },
    });
    const player = new Player('Power grid owner', country);
    const power = new PlayerPowerTrait(player);
    const radar = new PlayerRadarTrait();
    const gameOpts = { gameSpeed: 3 };
    const rules = {
        general: {
            buildSpeed: 0.67,
            multipleFactory: 0.8,
            lowPowerPenaltyModifier: 1,
            minLowPowerProductionSpeed: 0.1,
            maxLowPowerProductionSpeed: 0.9,
            repair: { repairRate: 0.01, repairStep: 20, repairPercent: 0.25 },
        },
        buildingRules: new Map(),
        infantryRules: new Map(),
        vehicleRules: new Map(),
        aircraftRules: new Map(),
    };
    const map = {
        tiles: { getByMapCoords: (rx: number, ry: number) => ({ rx, ry }) },
        technosByTile: { add() {}, remove() {} },
        tileOccupation: { occupyTileRange() {}, unoccupyTileRange() {} },
    };
    const game = new Game(world, map, rules, {}, {}, '1', 0, gameOpts, {}, players,
        { cleanupUnit() {} }, new Alliances(players), new BoxedVar(0), {}, {});
    const production = new Production(player, 10, gameOpts, rules, []);
    player.powerTrait = power;
    player.radarTrait = radar;
    player.production = production;
    player.credits = 1000;
    players.addPlayer(player);
    game.traits.add(new PowerTrait());
    game.traits.add(new RadarTrait());
    game.traits.add(new ProductionTrait(rules, new BoxedVar(false)));

    function createBuilding(name: string, power: number, radar = false) {
        const building = new Building(name, { name, cost: 600, power, radar } as TechnoRules, {
            foundationCenter: { x: 0, y: 0 },
            foundation: { width: 1, height: 1 },
        });
        building.id = game.nextObjectId.value++;
        building.position = {};
        const health = new HealthTrait(100, building, 0.5, 0.25);
        const repair = new AutoRepairTrait();
        const warp = new WarpedOutTrait(building);
        building.healthTrait = health;
        building.warpedOutTrait = warp;
        building.addTrait(health);
        building.addTrait(repair);
        building.addTrait(warp);
        building.setBuildStatus(BuildStatus.Ready, game);
        return { building, health, repair, warp };
    }

    function spawn(building: Building) {
        player.addOwnedObject(building as unknown as Parameters<Player['addOwnedObject']>[0]);
        game.spawnObject(building, { rx: building.id, ry: 0 });
    }

    return { game, player, power, radar, production, createBuilding, spawn, healthContext: game as unknown as World };
}

test('damage and paid repair update generated power, radar and production in the same tick', () => {
    const { game, player, power, radar, production, createBuilding, spawn, healthContext } = createPowerGrid();
    const plant = createBuilding('NAPOWR', 150);
    const consumer = createBuilding('NARADR', -100, true);
    spawn(plant.building);
    spawn(consumer.building);
    expect(power.debugGetState()).toEqual({ power: 150, drain: 100 });
    expect(radar.isDisabled()).toBe(false);

    const events: [number, EventType][] = [];
    game.events.subscribe((event) => {
        if ([EventType.PowerLow, EventType.PowerChange, EventType.PowerRestore, EventType.HealthChange].includes(event.type)) {
            events.push([game.currentTick, event.type]);
        }
    });
    const previousHealth: number[] = [];
    plant.building.addTrait({
        [NotifyHealthChange.onChange](_building: Building, _game: Game, oldHealth: number) {
            previousHealth.push(oldHealth);
        },
    });

    game.currentTick = 5;
    plant.health.inflictDamage(40, consumer.building, healthContext);
    expect(plant.health.health).toBe(60);
    expect(power.debugGetState()).toEqual({ power: 90, drain: 100 });
    expect(power.isLowPower()).toBe(true);
    expect(radar.isDisabled()).toBe(true);
    expect(Reflect.get(production, 'buildSpeedModifier')).toBeCloseTo(0.8);

    game.currentTick = 6;
    plant.health.inflictDamage(10, consumer.building, healthContext);
    expect(power.debugGetState()).toEqual({ power: 75, drain: 100 });
    expect(Reflect.get(production, 'buildSpeedModifier')).toBeCloseTo(0.5);

    game.currentTick = 7;
    plant.repair.setDisabled(false);
    plant.building.update(game);
    expect(plant.health.health).toBe(70);
    expect(player.credits).toBe(970);
    expect(power.debugGetState()).toEqual({ power: 105, drain: 100 });
    expect(power.isLowPower()).toBe(false);
    expect(radar.isDisabled()).toBe(false);
    expect(Reflect.get(production, 'buildSpeedModifier')).toBe(1);
    expect(previousHealth).toEqual([100, 60, 50]);
    expect(events).toEqual([
        [5, EventType.PowerLow], [5, EventType.PowerChange], [5, EventType.HealthChange],
        [6, EventType.PowerChange], [6, EventType.HealthChange],
        [7, EventType.PowerRestore], [7, EventType.PowerChange], [7, EventType.HealthChange],
    ]);
});

test('health changes leave fixed drain alone and an unspawned generator registers its current health on return', () => {
    const { game, power, createBuilding, spawn, healthContext } = createPowerGrid();
    const plant = createBuilding('NAPOWR', 150);
    const consumer = createBuilding('NARADR', -100, true);
    spawn(plant.building);
    spawn(consumer.building);

    const powerChanges: number[] = [];
    game.events.subscribe((event) => {
        if (event.type === EventType.PowerChange) powerChanges.push(event.power);
    });
    consumer.health.inflictDamage(25, plant.building, healthContext);
    expect(power.debugGetState()).toEqual({ power: 150, drain: 100 });
    expect(powerChanges).toEqual([]);

    game.limboObject(plant.building, { selected: false });
    plant.health.inflictDamage(50, consumer.building, healthContext);
    expect(power.debugGetState()).toEqual({ power: 0, drain: 100 });
    game.unlimboObject(plant.building, { rx: 0, ry: 0 });
    expect(power.debugGetState()).toEqual({ power: 75, drain: 100 });
    expect(powerChanges).toEqual([0, 75]);
});

test('a frozen plant transfers without power and registers damaged output with its new owner on release', () => {
    const { game, power, createBuilding, spawn, healthContext } = createPowerGrid();
    const recipient = new Player('Plant recipient');
    const recipientPower = new PlayerPowerTrait(recipient);
    recipient.powerTrait = recipientPower;
    recipient.credits = 1000;
    const plant = createBuilding('NAPOWR', 150);
    plant.building.unitOrderTrait = { getCurrentTask: () => undefined };
    plant.building.temporalTrait = new TemporalTrait(plant.building);
    spawn(plant.building);

    const attacker = new GameObject(ObjectType.Infantry, 'CLEG', {}, {});
    const temporal = new TemporalTrait(attacker);
    temporal.updateTarget(plant.building, { rules: { damage: 5 } }, healthContext);
    game.changeObjectOwner(plant.building, recipient);
    const frozenGrid = [power.debugGetState().power, recipientPower.debugGetState().power];
    temporal.releaseCurrentTarget(healthContext);
    plant.health.inflictDamage(40, attacker, healthContext);
    expect(frozenGrid).toEqual([0, 0]);
    expect(power.debugGetState()).toEqual({ power: 0, drain: 0 });
    expect(recipientPower.debugGetState()).toEqual({ power: 90, drain: 0 });

    plant.repair.setDisabled(false);
    plant.building.update(game);
    expect(recipient.credits).toBe(970);
    expect(recipientPower.debugGetState()).toEqual({ power: 120, drain: 0 });
});

test('repeated warp orders and limbo cycles account for each in-world power transition once', () => {
    const { game, power, radar, createBuilding, spawn, healthContext } = createPowerGrid();
    const plant = createBuilding('NAPOWR', 150);
    const consumer = createBuilding('NARADR', -100, true);
    spawn(plant.building);
    spawn(consumer.building);

    const worldNotifications: boolean[] = [];
    const localNotifications: boolean[] = [];
    game.traits.add({
        [NotifyWorldWarpChange.onChange](object: Building, _game: Game, active: boolean) {
            if (object === plant.building) worldNotifications.push(active);
        },
    });
    plant.building.addTrait({
        [NotifyWarpChange.onChange](_object: Building, _game: Game, active: boolean) {
            localNotifications.push(active);
        },
    });

    plant.warp.setActive(true, true, game);
    plant.warp.setActive(true, true, game);
    plant.warp.setTimed(2, false, game);
    expect(power.debugGetState()).toEqual({ power: 0, drain: 100 });
    expect(radar.isDisabled()).toBe(true);

    game.limboObject(plant.building, { selected: false });
    plant.health.inflictDamage(20, consumer.building, healthContext);
    game.unlimboObject(plant.building, { rx: 0, ry: 0 });
    expect(power.debugGetState()).toEqual({ power: 0, drain: 100 });
    plant.building.update(game);
    expect(plant.warp.isActive()).toBe(true);
    plant.building.update(game);
    plant.warp.expire(game);
    expect(power.debugGetState()).toEqual({ power: 120, drain: 100 });
    expect(radar.isDisabled()).toBe(false);

    // Releasing a target that left the map cannot register it until it returns.
    plant.warp.setActive(true, true, game);
    game.limboObject(plant.building, { selected: false });
    plant.warp.expire(game);
    expect(power.debugGetState()).toEqual({ power: 0, drain: 100 });
    game.unlimboObject(plant.building, { rx: 0, ry: 0 });
    expect(power.debugGetState()).toEqual({ power: 120, drain: 100 });
    expect(worldNotifications).toEqual([true, false, true]);
    expect(localNotifications).toEqual([true, true, true, false, false, true, false]);

    consumer.warp.setActive(true, true, game);
    consumer.warp.setTimed(1, false, game);
    expect(power.debugGetState()).toEqual({ power: 120, drain: 0 });
    expect(radar.isDisabled()).toBe(true);
    consumer.building.update(game);
    consumer.warp.expire(game);
    expect(power.debugGetState()).toEqual({ power: 120, drain: 100 });
    expect(radar.isDisabled()).toBe(false);
});

test('warping a superweapon site adjusts only timers that require power', () => {
    const { game, player, power, createBuilding, spawn, healthContext } = createPowerGrid();
    const weapons = new PlayerSuperWeaponsTrait();
    player.superWeaponsTrait = weapons;
    game.traits.add(new SuperWeaponsTrait());

    function registerWeapon(building: Building, name: string, isPowered: boolean) {
        const weapon = new SuperWeapon(name, { isPowered, rechargeTime: 5 }, player);
        weapons.add(weapon);
        building.superWeaponTrait = new SuperWeaponTrait(name);
        building.addTrait(building.superWeaponTrait);
        spawn(building);
        return weapon;
    }

    const plant = createBuilding('NAPOWR', 300);
    const radar = createBuilding('AMRADR', -50, true);
    const chronosphere = createBuilding('GACSPH', -200);
    spawn(plant.building);
    const paradrop = registerWeapon(radar.building, 'AmericanParaDropSpecial', false);
    const chrono = registerWeapon(chronosphere.building, 'ChronoSphereSpecial', true);

    plant.health.inflictDamage(90, radar.building, healthContext);
    expect(power.isLowPower()).toBe(true);
    expect(chrono.status).toBe(SuperWeaponStatus.Paused);
    radar.warp.setActive(true, true, game);
    paradrop.update(game);
    radar.warp.expire(game);
    paradrop.update(game);
    plant.health.healToFull(plant.building, healthContext);
    expect(paradrop.status).toBe(SuperWeaponStatus.Charging);
    expect(paradrop.chargeTicks).toBe(paradrop.rechargeTicks - 2);
    expect(chrono.status).toBe(SuperWeaponStatus.Charging);

    chronosphere.warp.setActive(true, true, game);
    expect(chrono.status).toBe(SuperWeaponStatus.Paused);
    chronosphere.warp.expire(game);
    expect(chrono.status).toBe(SuperWeaponStatus.Charging);
});

test('structure production advances when a blackout outlasts the last zero-load generator', () => {
    const { game, player, power, production, createBuilding, spawn } = createPowerGrid();
    const plant = createBuilding('NAPOWR', 150);
    const yard = createBuilding('NACNST', 0);
    yard.building.rules.factory = FactoryType.BuildingType;
    yard.building.factoryTrait = new FactoryTrait(FactoryType.BuildingType);
    yard.building.addTrait(yard.building.factoryTrait);
    spawn(plant.building);
    spawn(yard.building);

    const queue = new ProductionQueue(QueueType.Structures, 1, 1);
    production.addQueue(queue.type, queue);
    queue.push({ name: 'NAPOWR', buildTimeMultiplier: 1 }, 1, 600);

    power.setBlackoutFor(300, game);
    expect(Reflect.get(production, 'buildSpeedModifier')).toBe(0.9);
    plant.warp.setActive(true, true, game);
    expect(power.debugGetState()).toEqual({ power: 0, drain: 0 });
    expect(power.isLowPower()).toBe(true);

    for (let tick = 0; tick < 100; tick++) {
        game.traits.get(PowerTrait)[NotifyTick.onTick](game);
        game.traits.get(ProductionTrait)[NotifyTick.onTick](game);
    }
    expect(power.getBlackoutDuration()).toBe(200);
    expect(queue.getFirst().creditsSpent).toBeGreaterThan(0);
    expect(player.credits).toBe(1000 - queue.getFirst().creditsSpent);
    expect(Reflect.get(production, 'buildSpeedModifier')).toBe(0.9);
});
