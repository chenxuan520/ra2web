import { estimatedCombatWeapons, estimatedHitPoints, estimatedMaxHitPoints, isObservedLivingUnit } from "../../../common/observedUnit";
import { AttackState, GameApi, GameMath, MapApi, ObjectType, StanceType, UnitData, Vector2, ZoneType } from "../../../../../game-api";
import { getDistanceBetweenUnits } from "../../../map/map";

/** Exact own weapons or explicitly estimated public apparent weapons; never hidden runtime state. */
export function getCombatWeapon(attacker: UnitData, target: UnitData, currentStanceOnly = false, game?: GameApi) {
    if (!isObservedLivingUnit(target)) return null;
    let best: { weapon: any; damage: number; range: number; damageKnown: boolean } | null = null;
    let weapons: any[] = estimatedCombatWeapons(attacker, game);
    // AttackTrait allows only the current stance's weapon for deploy-fire units.
    // An area deploy weapon fires at its own tile, never at a selected enemy.
    // External stance is unknown: retain both nominal alternatives rather than
    // infer standing. The loop still excludes area-fire from directed threats.
    if (currentStanceOnly && attacker.rules.deployFire && attacker.stance !== undefined) {
        const deployedWeapon = attacker.rules.deployFireWeapon === 0 ? weapons[0] : weapons[1];
        weapons = (attacker.stance as any) === StanceType.Deployed
            ? [deployedWeapon?.rules.areaFire ? undefined : deployedWeapon]
            : weapons.filter(weapon => weapon !== deployedWeapon);
    }
    for (const weapon of weapons) {
        if (!weapon || weapon.rules?.neverUse) continue;
        if (currentStanceOnly && (weapon.rules?.areaFire ||
            (weapon.warheadRules?.radiation && (target.rules.immuneToRadiation || (target.type as any) === ObjectType.Building)))) continue;
        const projectile = weapon.projectileRules;
        if (target.zone === ZoneType.Air ? !projectile?.isAntiAir : !projectile?.isAntiGround) continue;
        // Buildings have no zone; waterborne units also require an anti-ground weapon.
        const multiplier = weapon.warheadRules?.verses?.get(target.rules.armor) ?? 1;
        if (multiplier <= 0) continue;
        const special = weapon.warheadRules?.temporal || weapon.warheadRules?.mindControl || weapon.warheadRules?.parasite;
        const damageKnown = !weapon.rules?.spawner;
        const damage = Math.max(0, weapon.rules?.damage ?? 0) * Math.max(1, weapon.rules?.burst ?? 1) * multiplier;
        if (damage <= 0 && !special && damageKnown) continue;
        // Spawner Damage=1 controls launching a separate unit; it is not a
        // missile impact estimate and must not reserve a fictitious volley.
        const effectiveDamage = currentStanceOnly && !damageKnown ? 0 : damage || Math.max(1, estimatedHitPoints(target, game) ?? estimatedMaxHitPoints(target) ?? 100);
        const candidate = { weapon, damage: effectiveDamage, range: weapon.maxRange ?? 0, damageKnown };
        if (!best || candidate.damage / Math.max(1, weapon.rules?.rof ?? 1) >
            best.damage / Math.max(1, best.weapon.rules?.rof ?? 1)) best = candidate;
    }
    return best;
}

export function isMissileArtillery(unit: UnitData): boolean {
    return unit.name === "V3" && !!unit.primaryWeapon?.rules.spawner;
}

export function isFiringBurst(unit: UnitData): boolean {
    if (unit.isFiring || [AttackState.FireUp, AttackState.Firing].includes(unit.attackState as any)) return true;
    if ((unit.attackState as any) !== AttackState.PrepareToFire) return false;
    // AttackTask stays in PrepareToFire for the entire ROF cooldown. A real
    // positive cooldown proves the first shot has fired; zero/unknown cooldown
    // still protects initial aiming. Keep multishot bursts and missile launches
    // protected because the API does not expose their remaining sub-shots.
    const weapons = [unit.primaryWeapon, unit.secondaryWeapon].filter(weapon => weapon && !weapon.rules?.areaFire);
    const knownRecovery = unit.isFiring === false && weapons.length > 0 &&
        weapons.every(weapon => !weapon.rules?.spawner && (weapon.rules?.burst ?? 1) <= 1) &&
        weapons.some(weapon => Number.isFinite(weapon.cooldownTicks) && weapon.cooldownTicks > 6);
    return !knownRecovery;
}

/** Deterministic, armor-aware focus fire with a per-update volley reservation. */
export function chooseTacticalTarget(
    attacker: UnitData,
    targets: UnitData[],
    committedDamage: Map<number, number>,
    currentTargetId?: number,
    game?: GameApi,
): UnitData | null {
    if (isMissileArtillery(attacker)) targets = targets.filter(target => (target.type as any) === ObjectType.Building);
    if (attacker.name === "ZEP") targets = targets.filter(target => (target.type as any) === ObjectType.Building ||
        getDistanceBetweenUnits(attacker, target) <= (attacker.primaryWeapon?.maxRange ?? 0) + 0.5 ||
        !!getCombatWeapon(target, attacker, true, game));
    const currentTarget = targets.find(target => target.id === currentTargetId);
    if (currentTarget && isFiringBurst(attacker) && getCombatWeapon(attacker, currentTarget, false, game)) return currentTarget;

    let best: UnitData | null = null;
    let bestScore = -Infinity;
    for (const target of targets) {
        // Rank an engagement, including a GI's available deployment. Do not
        // discard every alternative merely because one target is within a
        // nominal range: terrain and stance can still prevent that shot.
        // Command execution and volley reservation validate the current stance.
        const attack = getCombatWeapon(attacker, target, false, game);
        if (!attack) continue;
        const distance = getDistanceBetweenUnits(attacker, target);
        const committed = committedDamage.get(target.id) ?? 0;
        const remainingHealth = Math.max(1, (estimatedHitPoints(target, game) ?? estimatedMaxHitPoints(target) ?? 100) - committed);
        const threat = getCombatWeapon(target, attacker, false, game);
        const damageEfficiency = attack.damage / Math.max(1,
            Math.abs(attack.weapon.rules?.damage ?? attack.damage) * Math.max(1, attack.weapon.rules?.burst ?? 1));
        let score = 40 * Math.min(2, damageEfficiency) + 60 * Math.min(1, attack.damage / remainingHealth);
        if (threat) {
            score += target.rules.harvester ? 5 : (40 + Math.min(40, threat.damage / Math.max(1, threat.weapon.rules?.rof ?? 1) * 4));
        }
        const isArmedDefense = (target.type as any) === ObjectType.Building &&
            Boolean(target.rules.primary || target.rules.secondary || target.rules.canBeOccupied);
        const isCombatVehicle = ((target.rules.type === ObjectType.Vehicle || (target.type as any) === ObjectType.Vehicle)) &&
            (target.rules.primary || target.rules.secondary) && !target.rules.harvester;
        const hasCombatVehicleThreat = isCombatVehicle || targets.some(t => t.id !== target.id &&
            ((t.rules.type === ObjectType.Vehicle || (t.type as any) === ObjectType.Vehicle) && (t.rules.primary || t.rules.secondary) && !t.rules.harvester));
        if (isArmedDefense) score += 50;
        else if (isCombatVehicle) score += 60;
        else if (target.rules.weaponsFactory) score += 65;
        else if (target.rules.constructionYard) score += 45;
        else if (target.rules.refinery) score += 40;
        else if (target.rules.barracks) score += 30;
        else if (target.rules.harvester) score += hasCombatVehicleThreat ? -25 : 35;
        else if (target.rules.power > 0) score += 10;
        const isTankShooter = ["HTNK", "MTNK", "APOC", "MGTK", "TNKD", "SREF"].includes(attacker.name);
        const isLowThreatFootFodder =
            ["DOG", "ADOG", "E2", "ENGINEER", "SENGINEER"].includes(target.name) ||
            (target.name === "E1" && (target.veteranLevel ?? 0) < 2);
        if (hasCombatVehicleThreat && isTankShooter && isLowThreatFootFodder) {
            score -= 145;
        }
        if (attacker.name === "TANY" && isCombatVehicle) {
            score -= 220;
        }
        if (attacker.name === "TNKD" && !isCombatVehicle) {
            score -= 165;
        }
        if (target.zone === ZoneType.Air) score += target.name === "ZEP" ? 75 : 50;
        if (["SREF", "MGTK", "V3", "TTNK", "TNKD", "DESO", "YURI"].includes(target.name) && distance <= attack.range + 2) {
            score += 42;
        }
        if (target.name === "E1" && (target.veteranLevel ?? 0) >= 2 && distance <= attack.range + 2) {
            score += 65;
        }
        // Prioritize eliminating promoted Veteran/Elite enemy combat vehicles first!
        if (isCombatVehicle && (target.veteranLevel ?? 0) >= 1 && distance <= attack.range + 2) {
            score += 28 * (target.veteranLevel ?? 1);
        }
        // Lethal barrel-removal focus fire: armor/air units finish wounded enemy combat vehicles within 1-2 volleys
        // to immediately subtract enemy gun barrels (without causing overkill thanks to the -300 cap below).
        if (isCombatVehicle && attack.damage >= 45 && distance <= attack.range + 1.5 && remainingHealth <= attack.damage * 2.1) {
            score += 52;
        }
        if (remainingHealth <= (estimatedMaxHitPoints(target) ?? 100) * 0.35 && (!target.rules.harvester || !hasCombatVehicleThreat)) score += 35;
        // Focus-finish wounded Harvesters (`打残的1000血矿车必须集火秒掉，绝不打到半血换目标让4辆牛车轮流回矿场!`):
        const maxHpEst = estimatedMaxHitPoints(target) ?? 1000;
        if (target.rules.harvester && !hasCombatVehicleThreat && remainingHealth < maxHpEst * 0.92 && distance <= attack.range + 4) {
            score += 75 + Math.round((1 - remainingHealth / maxHpEst) * 45);
        }
        // Real-engine elevation advantage (`RangeHelper` + `LosHelper`):
        // Shooting down from high ground (`attacker.z > target.z`) extends effective range & sight;
        // targets up on a cliff (`target.z >= attacker.z + 2`) often block direct-fire LoS!
        const attackerZ = attacker.tile?.z ?? 0;
        const targetZ = target.tile?.z ?? 0;
        const effectiveRange = attackerZ > targetZ && attacker.zone !== ZoneType.Air ? attack.range + 1.25 : attack.range;
        if (attackerZ > targetZ) score += 14;
        else if (targetZ >= attackerZ + 2 && attacker.zone !== ZoneType.Air && !attack.weapon.projectileRules?.arcing) score -= 32;
        // Never march past something we can shoot to chase a slightly higher value target.
        score += distance <= effectiveRange ? 35 : -12 * (distance - effectiveRange);
        score -= distance * 1.5;
        const targetEstHp = estimatedHitPoints(target, game) ?? estimatedMaxHitPoints(target) ?? 100;
        if (committed > 0) {
            const focusLock =
                isTankShooter &&
                isCombatVehicle &&
                committed < targetEstHp * 1.05 &&
                distance <= effectiveRange + 0.75;
            score += focusLock ? 58 : 25;
        }
        if (target.id === currentTargetId) score += 15;
        if (committed >= targetEstHp * 1.05) score -= 340;
        if (score > bestScore || (score === bestScore && target.id < (best?.id ?? Infinity))) {
            best = target;
            bestScore = score;
        }
    }
    return best;
}

/** Pull injured units out of enemy range and kite only during a known weapon cooldown. */
export function getTacticalRetreatPoint(attacker: UnitData, targets: UnitData[], mapApi: MapApi,
    isSafeMove: (point: Vector2) => boolean = () => true, game?: GameApi): Vector2 | null {
    if (!attacker.canMove || attacker.zone === ZoneType.Air || attacker.rules.speedType === undefined ||
        (attacker.stance as any) === StanceType.Deployed || isFiringBurst(attacker)) return null;
    let nearestThreat: UnitData | undefined;
    let nearestDistance = Infinity;
    let threatRange = 0;
    for (const target of targets) {
        const weapon = getCombatWeapon(target, attacker, true, game);
        const distance = getDistanceBetweenUnits(attacker, target);
        const attack = getCombatWeapon(attacker, target, true, game);
        const needsMinimumRange = attack && distance < (attack.weapon.minRange ?? 0);
        if ((needsMinimumRange || (weapon && distance >= (weapon.weapon.minRange ?? 0) && distance <= weapon.range + 1)) &&
            distance < nearestDistance) {
            nearestThreat = target;
            nearestDistance = distance;
            threatRange = weapon?.range ?? 0;
        }
    }
    if (!nearestThreat) return null;
    const ownWeapon = getCombatWeapon(attacker, nearestThreat, true, game);
    const isBuildingThreat = (nearestThreat.type as any) === ObjectType.Building;
    const isVeteranOrElite =
        (attacker.veteranLevel ?? 0) >= 1 ||
        ["APOC", "MGTK", "SREF"].includes(attacker.name) ||
        (attacker.name === "E1" && (attacker.veteranLevel ?? 0) >= 2);
    const peelThreshold = attacker.name === "E1" && (attacker.veteranLevel ?? 0) >= 2 ? 0.55 : isVeteranOrElite ? 0.44 : 0.35;
    const injured = (attacker.hitPoints ?? Infinity) < (attacker.maxHitPoints ?? 0) * peelThreshold && !isBuildingThreat;
    const rangeAdvantage = ownWeapon ? ownWeapon.range - threatRange : 0;
    const canKite = ownWeapon && (rangeAdvantage >= 1.5 || (attacker.name === "HTNK" && nearestThreat.name === "MTNK" && rangeAdvantage >= 0.7)) &&
        ownWeapon.weapon.cooldownTicks > 8 &&
        nearestDistance < (isBuildingThreat ? threatRange + 0.75 : ownWeapon.range - 0.55);
    const insideMinimumRange = ownWeapon && nearestDistance < (ownWeapon.weapon.minRange ?? 0);
    const fleeCrusher = !isBuildingThreat && Boolean(attacker.rules?.crushable) && Boolean(nearestThreat.rules?.crusher) && nearestDistance <= 2.5;
    // Terrain Disadvantage Pull-Back: if an enemy tank/cannon on high ground (`z >= attacker.z + 2`) is shelling us
    // while we sit in the low-ground kill zone, pull back 2-3 tiles to force them down off the cliff!
    const underCliffDisadvantage =
        !isBuildingThreat &&
        (nearestThreat.tile?.z ?? 0) >= (attacker.tile?.z ?? 0) + 2 &&
        nearestDistance >= threatRange - 1.5;
    if (!injured && !canKite && !insideMinimumRange && !fleeCrusher && !underCliffDisadvantage) return null;

    // Integer tile destinations are stable across clients; the game still validates pathfinding.
    const dx = attacker.tile.rx - nearestThreat.tile.rx;
    const dy = attacker.tile.ry - nearestThreat.tile.ry;
    const distance = injured || fleeCrusher ? 3 : 2;
    const threats = targets.map(target => ({ target, weapon: getCombatWeapon(target, attacker, true, game) }))
        .filter(entry => !!entry.weapon);
    const minimumRangePenalty = (point: Vector2) => Math.max(0, (ownWeapon?.weapon.minRange ?? 0) -
        point.distanceTo(new Vector2(nearestThreat!.tile.rx, nearestThreat!.tile.ry)));
    const riskAt = (point: Vector2) => threats.reduce((total, { target, weapon }) => {
        const distance = point.distanceTo(new Vector2(target.tile.rx, target.tile.ry));
        return total + (distance < (weapon!.weapon.minRange ?? 0) ? 0 : Math.max(0, weapon!.range + 1 - distance) *
            weapon!.damage / Math.max(1, weapon!.weapon.rules?.rof ?? 1));
    }, minimumRangePenalty(point));
    const origin = new Vector2(attacker.tile.rx, attacker.tile.ry);
    const currentRisk = riskAt(origin);
    let best: Vector2 | null = null;
    let bestRisk = currentRisk;
    // Look to either side when a straight retreat is blocked. Never move into a
    // second gun line merely because it is farther from the closest opponent.
    for (const [vx, vy] of [[dx, dy], [dx - dy, dy + dx], [dx + dy, dy - dx]]) {
        const norm = Math.max(1, GameMath.sqrt(vx * vx + vy * vy));
        const point = new Vector2(Math.round(origin.x + vx / norm * distance), Math.round(origin.y + vy / norm * distance));
        if (point.equals(origin) || !isSafeMove(point)) continue;
        if (!injured && ownWeapon && point.distanceTo(new Vector2(nearestThreat.tile.rx, nearestThreat.tile.ry)) > ownWeapon.range) continue;
        const steps = Math.max(Math.abs(point.x - origin.x), Math.abs(point.y - origin.y));
        let passable = true;
        for (let step = 1; step <= steps; step++) {
            const tile = mapApi.getTile(Math.round(origin.x + (point.x - origin.x) * step / steps),
                Math.round(origin.y + (point.y - origin.y) * step / steps));
            if (!tile || !mapApi.isPassableTile(tile, attacker.rules.speedType, !!attacker.onBridge,
                (attacker.type as any) === ObjectType.Infantry)) {
                passable = false; break;
            }
        }
        if (!passable) continue;
        if (mapApi.findPath) {
            const start = mapApi.getTile(origin.x, origin.y), end = mapApi.getTile(point.x, point.y);
            if (!start || !end) continue;
            const path = mapApi.findPath(attacker.rules.speedType,
                { tile: start, onBridge: !!attacker.onBridge }, { tile: end, onBridge: !!attacker.onBridge },
                { bestEffort: false, maxExpandedNodes: 64 }).slice().reverse();
            const last = path.at(-1)?.tile;
            if (!last || last.rx !== point.x || last.ry !== point.y ||
                path.some(node => node.onBridge !== !!attacker.onBridge || !isSafeMove(new Vector2(node.tile.rx, node.tile.ry)))) continue;
        }
        const risk = riskAt(point);
        if (risk < bestRisk) { bestRisk = risk; best = point; }
    }
    return best;
}
