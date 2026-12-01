import { Coords } from "@/game/Coords";
import { BuildStatus } from "@/game/gameobject/Building";
import { LosHelper } from "@/game/gameobject/unit/LosHelper";
import { GameApi, ObjectType, OrderType, PlayerData, Tile, UnitData, Vector2, ZoneType } from "../../../../../game-api";
import { isObservedLivingUnit } from "../../../common/observedUnit";
import { getDistanceBetweenUnits } from "../../../map/map";
import { BatchableAction } from "../../actionBatcher";
import { getCombatWeapon, isFiringBurst } from "./tacticalTargeting";

const EGRESS_GAP = 4;
const EGRESS_LIFETIME = 18;
const MAX_REPAIR_PATH = 7;
const MAX_LOCAL_PATH_NODES = 64;
const MOVE_HEADINGS = [[-1, 0], [-1, -1], [0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1]];

const pointOf = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry);
const samePoint = (a: Tile, b: Tile) => a.rx === b.rx && a.ry === b.ry;
const groundVehicle = (unit: UnitData) => unit.zone === ZoneType.Ground && unit.rules.type === ObjectType.Vehicle &&
    !unit.onBridge && isObservedLivingUnit(unit);

interface Contact {
    unit: UnitData;
    hostiles: UnitData[];
}
interface Egress {
    at: Vector2;
    height: number;
    until?: number;
}

function visibleGround(game: GameApi, player: string, tile: Tile, unit: UnitData): boolean {
    return tile.z === unit.tile.z && !tile.onBridgeLandType && game.mapApi.isVisibleTile(tile, player) &&
        game.mapApi.isPassableTile(tile, unit.rules.speedType, false, false);
}

function shortRoute(game: GameApi, player: string, unit: UnitData, tile: Tile, safe: (tile: Tile) => boolean): Tile[] | undefined {
    if (!game.mapApi.findPath || !game.mapApi.isPassableTile || unit.rules.speedType === undefined ||
        !visibleGround(game, player, tile, unit) || !safe(tile)) return;
    if (samePoint(unit.tile, tile)) return [tile];
    const path = game.mapApi.findPath(unit.rules.speedType, { tile: unit.tile, onBridge: false }, { tile, onBridge: false }, {
        bestEffort: false, maxExpandedNodes: MAX_LOCAL_PATH_NODES,
        excludeNodes: node => node.onBridge || !visibleGround(game, player, node.tile, unit) || !safe(node.tile),
    });
    if (path.length <= MAX_REPAIR_PATH && path.some(node => samePoint(node.tile, unit.tile)) &&
        path.some(node => samePoint(node.tile, tile))) return path.map(node => node.tile);
}

function weaponCanReach(game: GameApi, player: string, source: UnitData, target: UnitData, weapon: UnitData["primaryWeapon"]) {
    if (!weapon || source.tile.z !== target.tile.z || source.onBridge || target.onBridge ||
        !game.mapApi.isVisibleTile(source.tile, player) || !game.mapApi.isVisibleTile(target.tile, player)) return false;
    const distance = weapon.rules.cellRangefinding ? getDistanceBetweenUnits(source, target) :
        source.worldPosition?.distanceTo(target.worldPosition) / Coords.LEPTONS_PER_TILE;
    if (!Number.isFinite(distance) || distance < (weapon.minRange ?? 0) || distance > weapon.maxRange) return false;
    const los = new LosHelper({
        getByMapCoords(x, y) {
            const tile = game.mapApi.getTile(x, y);
            return tile && game.mapApi.isVisibleTile(tile, player) ? tile : undefined;
        },
    }, { getBridgeOnTile: () => undefined });
    return los.hasLineOfSight(source.tile, target.tile, { ...weapon, warhead: { rules: weapon.warheadRules } });
}

function repairWeaponCanReach(game: GameApi, player: string, unit: UnitData, host: UnitData, continuing: boolean): boolean {
    const weapon = unit.primaryWeapon;
    return weapon?.rules?.damage < 0 && (continuing || weapon.cooldownTicks === 0) && !weapon.rules.neverUse &&
        weapon.projectileRules?.isAntiGround && weapon.warheadRules?.verses?.get(host.rules.armor) > 0 &&
        weaponCanReach(game, player, unit, host, weapon);
}

/** Verify the healer's own real negative-damage weapon, independently of its vehicle name. */
export function canHealWithCurrentWeapon(game: GameApi, player: string, unit: UnitData,
    host: UnitData, continuing = false): boolean {
    return host.hitPoints! < host.maxHitPoints! && repairWeaponCanReach(game, player, unit, host, continuing);
}

function defending(game: GameApi, contact: Contact): boolean {
    return contact.hostiles.some(enemy => {
        if (!isObservedLivingUnit(enemy) || enemy.rules.harvester || enemy.zone === ZoneType.Air) return false;
        const d = getDistanceBetweenUnits(contact.unit, enemy);
        return [getCombatWeapon(enemy, contact.unit, true, game), getCombatWeapon(contact.unit, enemy, true, game)]
            .some(attack => attack && d >= (attack.weapon.minRange ?? 0) && d <= attack.range + 1);
    });
}

/** Conservative time available to reach a depot, using only nominal public rules and own HP. */
function repairWindow(game: GameApi, host: UnitData): number {
    const drone = game.rulesApi?.vehicleRules?.get("DRON");
    const cutoff = game.rulesApi?.healthDisplayConditions?.conditionYellow;
    if (!drone) return 0;
    const rules = game.getRulesIni?.() as unknown as { getSection(name: string): {
        getNumber(key: string, fallback: number): number;
    } | undefined } | undefined;
    const general = rules?.getSection("General");
    const maxDamageModifier = Math.max(1, general?.getNumber("VeteranCombat", 1) ?? 1);
    const minReloadModifier = Math.min(1, general?.getNumber("VeteranROF", 1) ?? 1);
    const weapons = [drone.primary, drone.elitePrimary].filter(Boolean).map(name => game.rulesApi.getWeapon(name)).filter(Boolean);
    const pulses = weapons.flatMap(weapon => {
        const warhead = game.rulesApi.getWarhead(weapon.warhead);
        const damage = weapon.damage * (warhead?.verses?.get(host.rules.armor) ?? 0) * maxDamageModifier;
        const reload = Math.floor(weapon.rof * minReloadModifier);
        if (!warhead?.parasite || !(damage > 0) || !(reload > 0) || (warhead.culling && !Number.isFinite(cutoff))) return [];
        // Budget the most damaging apparent rules, even though the actual
        // current attacker and its arrival phase are unobserved.
        const minimumHp = warhead.culling ? host.maxHitPoints! * cutoff : 0;
        const survivingPulses = Math.max(0, Math.ceil((host.hitPoints! - minimumHp) / damage) - 1);
        return [survivingPulses * reload];
    });
    return pulses.length ? Math.min(...pulses) : 0;
}

export function getReachableParasiteDepot(game: GameApi, player: PlayerData, host: UnitData, hostiles: UnitData[],
    own: UnitData[], safe: (point: Vector2) => boolean, allowWaitingForDamage = false): UnitData | undefined {
    const repair = game.getGeneralRules?.()?.repair;
    if (!repair || !Number.isFinite(repair.uRepairRate) || !Number.isFinite(host.rules.speed) || !(host.rules.speed > 0) ||
        !Number.isFinite(repair.repairPercent) || !Number.isFinite(repair.repairStep) || repair.repairStep < 1 ||
        player.power?.isLowPower || !host.canMove || (!allowWaitingForDamage && !(host.hitPoints! < host.maxHitPoints!))) return;
    const price = repair.repairPercent * (host.purchaseValue ?? host.rules.cost) / host.maxHitPoints! * repair.repairStep;
    if (!Number.isFinite(price) || (repair.repairPercent > 0 && player.credits < Math.max(1, Math.floor(price)))) return;
    const available = repairWindow(game, host);
    const repairTicks = Math.ceil(repair.uRepairRate * (game.getBaseTickRate?.() ?? 0) * 60);
    if (!(repairTicks > 0) || available <= repairTicks) return;
    const art = game.getArtIni?.() as unknown as { getSection(name: string): { getNumberArray(key: string, re: RegExp, fallback: number[]): number[] } | undefined } | undefined;
    const depots = game.getVisibleUnits(player.name, "self", r => r.unitRepair && !r.unitReload)
        .map(id => game.getUnitData(id)).filter((d): d is UnitData => isObservedLivingUnit(d) &&
            d.owner === player.name && Number(d.buildStatus) === BuildStatus.Ready && d.isPoweredOn !== false &&
            d.rules.numberOfDocks > 0 && getDistanceBetweenUnits(host, d) <= MAX_REPAIR_PATH)
        .sort((a, b) => getDistanceBetweenUnits(host, a) - getDistanceBetweenUnits(host, b) || a.id - b.id);
    for (const depot of depots.slice(0, 2)) {
        const section = art?.getSection(depot.rules.imageName ?? depot.name);
        if (!section || !depot.worldPosition) continue;
        const [x, y] = section.getNumberArray("DockingOffset0", /,\s*/, [0, 0, 0]);
        const dock = game.mapApi.getTile(
            Math.floor((depot.worldPosition.x + x) / Coords.LEPTONS_PER_TILE),
            Math.floor((depot.worldPosition.z + y) / Coords.LEPTONS_PER_TILE));
        if (!dock || own.some(unit => unit.id !== host.id && samePoint(unit.tile, dock))) continue;
        const route = shortRoute(game, player.name, host, dock, tile => safe(new Vector2(tile.rx, tile.ry)) &&
            !hostiles.some(enemy => enemy.rules.isSelectableCombatant && !enemy.rules.harvester &&
                pointOf(enemy).distanceTo(new Vector2(tile.rx, tile.ry)) <= MAX_REPAIR_PATH));
        if (!route) continue;
        // The path uses neighboring cells. Budget one extra tile for turning
        // and use the slower diagonal distance for each potential step.
        const travelLength = route.length === 1 ? 0 : 1 + (route.length - 1) * Math.SQRT2;
        const travelTicks = Math.ceil(travelLength * Coords.LEPTONS_PER_TILE / host.rules.speed);
        if (travelTicks + repairTicks < available) return depot;
    }
}

function lockAway(game: GameApi, player: string, unit: UnitData, sources: Vector2[],
    safe: (point: Vector2) => boolean): Vector2 | undefined {
    const origin = pointOf(unit);
    const clearance = (point: Vector2) => Math.min(...sources.map(source => point.distanceTo(source)));
    const near = clearance(origin);
    if (!unit.canMove || near >= EGRESS_GAP) return;
    const candidates = MOVE_HEADINGS.map(([x, y]) => new Vector2(origin.x + x * EGRESS_GAP, origin.y + y * EGRESS_GAP))
        .filter(point => clearance(point) >= EGRESS_GAP).sort((a, b) => clearance(b) - clearance(a) || a.x - b.x || a.y - b.y);
    for (const point of candidates.slice(0, 3)) {
        const tile = game.mapApi.getTile(point.x, point.y);
        if (tile && shortRoute(game, player, unit, tile, step =>
            safe(new Vector2(step.rx, step.ry)) && clearance(new Vector2(step.rx, step.ry)) >= near)) return point;
    }
}

/** Plan repair first, one safe friendly shot source second, and spacing only while neither is available. */
export class InfectionResponse {
    private infected = new Map<number, Egress>();
    private recent: Egress[] = [];

    plan(game: GameApi, player: PlayerData, contacts: Contact[], target: Vector2,
        lastOrders: Record<number, BatchableAction>, safe: (unit: UnitData, point: Vector2) => boolean,
        medicTarget?: number): Map<number, BatchableAction> {
        const orders = new Map<number, BatchableAction>();
        if (!game.mapApi.isVisibleTile) return orders;
        const tick = game.getCurrentTick();
        const own = contacts.filter(({ unit }) => unit.owner === player.name && groundVehicle(unit) && !unit.rules.harvester);
        const infected = own.filter(({ unit }) => unit.hasActiveParasite === true);
        const current = new Map(infected.map(({ unit }) => [unit.id, { at: pointOf(unit), height: unit.tile.z }]));
        this.recent = this.recent.filter(record => record.until! > tick);
        for (const [id, record] of this.infected) {
            if (current.has(id)) continue;
            if (!isObservedLivingUnit(game.getUnitData(id))) this.recent.push({ ...record, until: tick + EGRESS_LIFETIME });
        }
        this.infected = current;
        if (!infected.length && !this.recent.length) return orders;

        const healthy = own.filter(({ unit }) => unit.hasActiveParasite !== true);
        const localVehicles = infected.length ? game.getVisibleUnits(player.name, "self", r => r.type === ObjectType.Vehicle)
            .map(id => game.getUnitData(id)).filter((unit): unit is UnitData => isObservedLivingUnit(unit) &&
                unit.owner === player.name && groundVehicle(unit)) : [];
        const living = localVehicles.filter(unit => unit.hasActiveParasite !== true);
        const yellow = game.rulesApi?.healthDisplayConditions?.conditionYellow ?? 0.5;
        const egress = [...this.recent];
        for (const { unit: host, hostiles } of infected) {
            if (host.hitPoints! <= host.maxHitPoints! * yellow) egress.push(current.get(host.id)!);
            const canHold = !isFiringBurst(host) && !host.isIdle && !defending(game, { unit: host, hostiles });
            const damaged = host.hitPoints! < host.maxHitPoints!;
            if (host.id === medicTarget) {
                if (canHold) orders.set(host.id, BatchableAction.noTarget(host.id, OrderType.Stop));
                continue;
            }
            const available = healthy.filter(contact => {
                const prev = lastOrders[contact.unit.id];
                const continuing = prev?.targetId === host.id && (prev.orderType === OrderType.ForceAttack ||
                    (prev.orderType === OrderType.Attack && contact.unit.primaryWeapon?.rules.damage < 0));
                return !orders.has(contact.unit.id) && (continuing || !isFiringBurst(contact.unit)) && !defending(game, contact);
            });
            const healer = available.find(({ unit }) => {
                const prev = lastOrders[unit.id];
                const continuing = prev?.orderType === OrderType.Attack && prev.targetId === host.id;
                return damaged ? canHealWithCurrentWeapon(game, player.name, unit, host, continuing) :
                    repairWeaponCanReach(game, player.name, unit, host, continuing);
            });
            if (healer) {
                if (damaged) orders.set(healer.unit.id, BatchableAction.toTargetId(healer.unit.id, OrderType.Attack, host.id));
                if (canHold) orders.set(host.id, BatchableAction.noTarget(host.id, OrderType.Stop));
                continue;
            }
            const depot = getReachableParasiteDepot(game, player, host, hostiles, localVehicles, point => safe(host, point), true);
            if (depot) {
                if (damaged) orders.set(host.id, BatchableAction.toTargetId(host.id, OrderType.Dock, depot.id));
                else if (canHold) orders.set(host.id, BatchableAction.noTarget(host.id, OrderType.Stop));
                continue;
            }
            const shooter = available.flatMap(({ unit }) => {
                const shot = getCombatWeapon(unit, host, true, game);
                const weapon = shot?.weapon;
                const prev = lastOrders[unit.id];
                const continuing = prev?.orderType === OrderType.ForceAttack && prev.targetId === host.id;
                if (!shot?.damageKnown || weapon !== unit.primaryWeapon || weapon.warheadRules?.affectsAllies !== true ||
                    weapon.warheadRules?.parasite || weapon.warheadRules?.mindControl || weapon.warheadRules?.temporal ||
                    weapon.rules.limboLaunch || weapon.projectileRules?.arcing ||
                    (!continuing && weapon.cooldownTicks !== 0) || !weaponCanReach(game, player.name, unit, host, weapon)) return [];
                const spread = weapon.warheadRules.cellSpread ?? 0;
                if (spread > 0 && living.some(other => getDistanceBetweenUnits(host, other) <= spread + 0.5)) return [];
                return [{ unit, damage: shot.damage, continuing }];
            }).sort((a, b) => Number(b.continuing) - Number(a.continuing) || b.damage - a.damage || a.unit.id - b.unit.id)[0];
            if (shooter) {
                orders.set(shooter.unit.id, BatchableAction.toTargetId(shooter.unit.id, OrderType.ForceAttack, host.id));
                if (canHold) orders.set(host.id, BatchableAction.noTarget(host.id, OrderType.Stop));
                continue;
            }

            if (isFiringBurst(host) || defending(game, { unit: host, hostiles })) continue;
            const otherVehicles = living.filter(unit => unit.tile.z === host.tile.z).map(pointOf);
            const step = lockAway(game, player.name, host, [target, player.startLocation, ...otherVehicles], point => safe(host, point));
            if (step) orders.set(host.id, BatchableAction.toPoint(host.id, OrderType.Move, step));
            else if (canHold) orders.set(host.id, BatchableAction.noTarget(host.id, OrderType.Stop));
        }

        for (const contact of healthy) {
            const { unit } = contact;
            if (!unit.canMove || orders.has(unit.id) || isFiringBurst(unit) || defending(game, contact)) continue;
            const nearby = egress.filter(record => record.height === unit.tile.z &&
                pointOf(unit).distanceTo(record.at) <= 2 * EGRESS_GAP).map(record => record.at);
            if (!nearby.length) continue;
            const step = lockAway(game, player.name, unit, nearby, point => safe(unit, point));
            if (step) orders.set(unit.id, BatchableAction.toPoint(unit.id, OrderType.Move, step));
            else if (!unit.isIdle && nearby.some(point => point.distanceTo(target) < EGRESS_GAP)) {
                orders.set(unit.id, BatchableAction.noTarget(unit.id, OrderType.Stop));
            }
        }
        return orders;
    }
}
