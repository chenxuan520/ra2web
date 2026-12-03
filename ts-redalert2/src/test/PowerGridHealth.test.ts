import { expect, test } from 'bun:test';
import { Alliances } from '@/game/Alliances';
import { Game } from '@/game/Game';
import { Player } from '@/game/Player';
import { PlayerList } from '@/game/PlayerList';
import { World } from '@/game/World';
import { EventType } from '@/game/event/EventType';
import { Building, BuildStatus } from '@/game/gameobject/Building';
import { AutoRepairTrait } from '@/game/gameobject/trait/AutoRepairTrait';
import { HealthTrait } from '@/game/gameobject/trait/HealthTrait';
import { WarpedOutTrait } from '@/game/gameobject/trait/WarpedOutTrait';
import { NotifyHealthChange } from '@/game/gameobject/trait/interface/NotifyHealthChange';
import { Production } from '@/game/player/production/Production';
import { PowerTrait as PlayerPowerTrait } from '@/game/player/trait/PowerTrait';
import { RadarTrait as PlayerRadarTrait } from '@/game/player/trait/RadarTrait';
import { TechnoRules } from '@/game/rules/TechnoRules';
import { PowerTrait } from '@/game/trait/PowerTrait';
import { ProductionTrait } from '@/game/trait/ProductionTrait';
import { RadarTrait } from '@/game/trait/RadarTrait';
import { BoxedVar } from '@/util/BoxedVar';

function createPowerGrid() {
    const world = new World();
    const players = new PlayerList();
    const player = new Player('Power grid owner');
    const power = new PlayerPowerTrait(player);
    const radar = new PlayerRadarTrait();
    const gameOpts = { gameSpeed: 3 };
    const rules = {
        general: {
            buildSpeed: 0.67,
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
        building.healthTrait = health;
        building.warpedOutTrait = new WarpedOutTrait(building);
        building.addTrait(health);
        building.addTrait(repair);
        building.setBuildStatus(BuildStatus.Ready, game);
        return { building, health, repair };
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
