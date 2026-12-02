import { estimatedHealthRatio, isObservedLivingUnit } from "../common/observedUnit";
import {
    GameApi,
    GameMath,
    GameObjectData,
    MovementZone,
    ObjectType,
    PlayerData,
    ProjectileRules,
    UnitData,
    WeaponRules,
} from "../../../game-api";
import { GlobalThreat } from "./threat";
import { getCachedTechnoRules } from "../common/rulesCache";

interface RearmingJetRecord {
    lastSeenTick: number;
    rx: number;
    ry: number;
    hpRatio: number;
    firepower: number;
    exitedNearShroud: boolean;
}

const REARM_JET_MEMORY_TICKS = 540; // ~36s: covers 1 full Harrier/Black Eagle pad return + reload sortie
const rearmJetMemoryByGame = new WeakMap<GameApi, Map<string, Map<number, RearmingJetRecord>>>();

function hasShroudWithinRadius(game: GameApi, playerName: string, rx: number, ry: number, radius: number): boolean {
    if (!game.mapApi?.getTile || !game.mapApi?.isVisibleTile) return false;
    for (let dx = -radius; dx <= radius; dx += radius) {
        for (let dy = -radius; dy <= radius; dy += radius) {
            if (dx === 0 && dy === 0) continue;
            const tile = game.mapApi.getTile(rx + dx, ry + dy);
            if (tile && !game.mapApi.isVisibleTile(tile, playerName)) {
                return true;
            }
        }
    }
    return false;
}

function updateAndReadRearmingJetThreat(
    game: GameApi,
    playerName: string,
    visibleAirUnitIds: number[],
): number {
    if (typeof game.getCurrentTick !== "function" || typeof game.getUnitData !== "function") {
        return 0;
    }
    let byPlayer = rearmJetMemoryByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        rearmJetMemoryByGame.set(game, byPlayer);
    }
    let records = byPlayer.get(playerName);
    if (!records) {
        records = new Map();
        byPlayer.set(playerName, records);
    }

    const tick = game.getCurrentTick();
    const visibleSet = new Set<number>(visibleAirUnitIds);

    for (const id of visibleAirUnitIds) {
        const obj = game.getUnitData(id);
        const rules = getCachedTechnoRules(game, id);
        if (!obj || !rules || (rules.name !== "ORCA" && rules.name !== "BEAG")) continue;
        if (!isObservedLivingUnit(obj)) {
            records.delete(id);
            continue;
        }
        const hpRatio = estimatedHealthRatio(obj, game) ?? 1;
        if (hpRatio <= 0.35) {
            records.delete(id);
            continue;
        }
        records.set(id, {
            lastSeenTick: tick,
            rx: obj.tile.rx,
            ry: obj.tile.ry,
            hpRatio,
            firepower: calculateFirepowerForUnit(game, obj),
            exitedNearShroud: hasShroudWithinRadius(game, playerName, obj.tile.rx, obj.tile.ry, 4),
        });
    }

    let rememberedThreat = 0;
    for (const [id, rec] of records) {
        if (visibleSet.has(id)) continue;
        if (tick - rec.lastSeenTick > REARM_JET_MEMORY_TICKS || !rec.exitedNearShroud) {
            records.delete(id);
            continue;
        }
        rememberedThreat += rec.firepower * 0.85;
    }
    return rememberedThreat;
}

export function calculateGlobalThreat(game: GameApi, playerData: PlayerData, visibleAreaPercent: number, accurateWeapons = false): GlobalThreat {
    let groundUnits = game.getVisibleUnits(
        playerData.name,
        "enemy",
        (r) => r.type == ObjectType.Vehicle || r.type == ObjectType.Infantry,
    );
    let airUnits = game.getVisibleUnits(playerData.name, "enemy", (r) => r.movementZone == MovementZone.Fly);
    let groundDefence = game
        .getVisibleUnits(playerData.name, "enemy", (r) => r.type == ObjectType.Building)
        .filter((unitId) => isAntiGround(game, unitId));
    let antiAirPower = game
        .getVisibleUnits(playerData.name, "enemy", (r) => accurateWeapons || r.type != ObjectType.Building)
        .filter((unitId) => isAntiAir(game, unitId, accurateWeapons));

    let ourAntiGroundUnits = game
        .getVisibleUnits(playerData.name, "self", (r) => r.isSelectableCombatant)
        .filter((unitId) => isAntiGround(game, unitId));
    let ourAntiAirUnits = game
        .getVisibleUnits(playerData.name, "self", (r) => r.isSelectableCombatant || r.type === ObjectType.Building)
        .filter((unitId) => isAntiAir(game, unitId, accurateWeapons));
    let ourGroundDefence = game
        .getVisibleUnits(playerData.name, "self", (r) => r.type === ObjectType.Building)
        .filter((unitId) => isAntiGround(game, unitId));
    let ourAirUnits = game.getVisibleUnits(
        playerData.name,
        "self",
        (r) => r.movementZone == MovementZone.Fly && r.isSelectableCombatant,
    );

    let observedGroundThreat = calculateFirepowerForUnits(game, groundUnits);
    let observedAirThreat =
        calculateFirepowerForUnits(game, airUnits) +
        updateAndReadRearmingJetThreat(game, playerData.name, airUnits);
    let observedAntiAirThreat = calculateFirepowerForUnits(game, antiAirPower);
    let observedGroundDefence = calculateFirepowerForUnits(game, groundDefence);

    let ourAntiGroundPower = calculateFirepowerForUnits(game, ourAntiGroundUnits);
    let ourAntiAirPower = calculateFirepowerForUnits(game, ourAntiAirUnits);
    let ourAirPower = calculateFirepowerForUnits(game, ourAirUnits);
    let ourGroundDefencePower = calculateFirepowerForUnits(game, ourGroundDefence);

    return new GlobalThreat(
        visibleAreaPercent,
        observedGroundThreat,
        observedAirThreat,
        observedAntiAirThreat,
        observedGroundDefence,
        ourGroundDefencePower,
        ourAntiGroundPower,
        ourAntiAirPower,
        ourAirPower,
    );
}

// For the purposes of determining if units can target air/ground, we look purely at the technorules and only the base weapon (not elite)
// This excludes some special cases such as IFVs changing turrets, but we have to deal with it for now.
function isAntiGround(gameApi: GameApi, unitId: any): boolean {
    return testProjectile(gameApi, unitId, (p) => p.isAntiGround);
}
function isAntiAir(gameApi: GameApi, unitId: any, accurateWeapons = false): boolean {
    return testProjectile(gameApi, unitId, (p) => p.isAntiAir, accurateWeapons);
}

function testProjectile(gameApi: GameApi, unitId: any, test: (p: ProjectileRules) => boolean, accurateWeapons = false) {
    const rules = getCachedTechnoRules(gameApi, unitId);
    if (!rules || !(rules.primary || rules.secondary)) {
        return false;
    }

    const primaryWeapon = rules.primary ? gameApi.rulesApi.getWeapon(rules.primary) : null;
    const primaryProjectile = getProjectileRules(gameApi, primaryWeapon);
    if (primaryProjectile && test(primaryProjectile) && (!accurateWeapons || !primaryWeapon?.neverUse)) {
        return true;
    }

    const secondaryWeapon = rules.secondary ? gameApi.rulesApi.getWeapon(rules.secondary) : null;
    const secondaryProjectile = getProjectileRules(gameApi, secondaryWeapon);
    if (secondaryProjectile && test(secondaryProjectile) && (!accurateWeapons || !secondaryWeapon?.neverUse)) {
        return true;
    }

    return false;
}

function getProjectileRules(gameApi: GameApi, weapon: WeaponRules | null): ProjectileRules | null {
    const primaryProjectile = weapon ? gameApi.rulesApi.getProjectile(weapon.projectile) : null;
    return primaryProjectile;
}

function calculateFirepowerForUnit(gameApi: GameApi, gameObjectData: GameObjectData): number {
    const rules = getCachedTechnoRules(gameApi, gameObjectData.id);
    if (!rules) {
        return 0;
    }
    let threat = 0;
    // An unseen private HP field does not make an observed gun harmless.
    // With no visible health bar, use its full nominal firepower conservatively.
    const hpRatio = estimatedHealthRatio(gameObjectData, gameApi) ?? 1;

    if (rules.primary) {
        const weapon = gameApi.rulesApi.getWeapon(rules.primary);
        threat += (hpRatio * ((weapon.damage + 1) * GameMath.sqrt(weapon.range + 1))) / Math.max(weapon.rof, 1);
    }
    if (rules.secondary) {
        const weapon = gameApi.rulesApi.getWeapon(rules.secondary);
        threat += (hpRatio * ((weapon.damage + 1) * GameMath.sqrt(weapon.range + 1))) / Math.max(weapon.rof, 1);
    }
    return Math.min(800, threat);
}

function calculateFirepowerForUnits(game: GameApi, unitIds: any[]) {
    let threat = 0;
    unitIds.forEach((unitId) => {
        const gameObjectData = game.getGameObjectData(unitId);
        if (gameObjectData) {
            threat += calculateFirepowerForUnit(game, gameObjectData);
        }
    });
    return threat;
}
