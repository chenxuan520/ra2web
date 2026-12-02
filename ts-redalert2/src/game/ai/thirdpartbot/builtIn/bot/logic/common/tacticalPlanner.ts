import { isObservedLivingUnit } from "./observedUnit";
import { GameApi, GameMath, ObjectType, SpeedType, Tile, UnitData, Vector2, ZoneType } from "../../../game-api";
import { isOwnedByNeutral } from "./utils";
import {
    estimatedDefenseRange,
    getKnownEnemyBuildings,
    isArmedEnemyStructure,
    RememberedEnemyBuilding,
    updateEnemyIntel,
} from "./enemyIntel";
import { evaluateCorridorPotential, sampleBattlefieldAt } from "./battlefieldField";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

export interface SpatialEnemyCluster {
    id: string;
    centroid: Vector2;
    radius: number;
    tankCount: number;
    antiAirCount: number;
    infantryCount: number;
    towerCount: number;
    harvesterCount: number;
    combatPower: number;
    antiAirPower: number;
    velocity: Vector2;
    unitIds: number[];
}

export interface TacticalSnapshot {
    tick: number;
    clusters: SpatialEnemyCluster[];
    enemyFactories: Vector2[];
    knownBuildings: RememberedEnemyBuilding[];
    visibleEnemies: UnitData[];
}

export interface EngagementAssessment {
    /** Continuous win confidence in `[0, 1]` (`0.70+` = high-confidence win; `0.45..0.70` = standoff/poke; `<0.45` = retreat!) */
    winConfidence: number;
    ourCombatPower: number;
    localEnemyPower: number;
    reinforcementPower: number;
    localEnemyTanks: number;
    hasEscortCover: boolean;
    hasAntiAirCover: boolean;
    verdict: "decisive_engage" | "standoff_kite" | "retreat_avoid";
}

export interface TacticalCorridor {
    waypoints: Vector2[];
    totalRisk: number;
    isSafe: boolean;
}

const snapshotCache = new WeakMap<GameApi, Map<string, TacticalSnapshot>>();

function vetPowerMultiplier(vetLevel?: number): number {
    const lvl = vetLevel ?? 0;
    if (lvl >= 2) return 2.15;
    if (lvl >= 1) return 1.58;
    return 1.0;
}

/**
 * Compute single-unit Lanchester combat power (`sqrt(EHP * DPS)` scaled so 0-star Rhino `HTNK` = 100).
 */
export function unitLanchesterPower(
    name: string,
    type: ObjectType | undefined,
    vetLevel = 0,
    hpRatio = 1,
    hasFrontScreen = true,
): number {
    const vm = vetPowerMultiplier(vetLevel);
    const hf = 0.55 + 0.45 * Math.max(0.1, Math.min(1, hpRatio));
    let base = 0;
    if (name === "HTNK") base = 100;
    else if (name === "MTNK") base = 78;
    else if (name === "APOC") base = 185;
    else if (name === "MGTK") base = hasFrontScreen ? 136 : 102;
    else if (name === "SREF") base = hasFrontScreen ? 132 : 68;
    else if (name === "TNKD") base = 122;
    else if (name === "TTNK") base = 96;
    else if (name === "V3") base = hasFrontScreen ? 75 : 25;
    else if (name === "HTK" || name === "FV") base = 48;
    else if (name === "DRON") base = 55;
    else if (name === "JUMPJET") base = 72;
    else if (name === "ZEP") base = 220;
    else if (name === "BEAG") base = 95;
    else if (name === "ORCA") base = 75;
    else if (name === "DESO") base = 88;
    else if (name === "SNIPE" || name === "YURI" || name === "TANY") base = 70;
    else if (type === ObjectType.Infantry) base = name === "E1" ? 18 : name === "DOG" || name === "ADOG" ? 14 : 15;
    else if (type === ObjectType.Vehicle) base = 70;
    return base * vm * hf;
}

/**
 * Build a per-tick Spatial Enemy Cluster Snapshot (`观察敌方每处坦克群的位置、数量、防空、防御塔与动向`)
 * using ONLY legal player vision (`getVisibleUnits`) and remembered scout intel (`updateEnemyIntel`).
 */
export function getTacticalSnapshot(game: GameApi, playerName: string): TacticalSnapshot {
    let byPlayer = snapshotCache.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        snapshotCache.set(game, byPlayer);
    }
    const tick = game.getCurrentTick();
    const cached = byPlayer.get(playerName);
    if (cached && cached.tick === tick) {
        return cached;
    }

    const visibleEnemies = game
        .getVisibleUnits(playerName, "enemy")
        .map((id) => game.getUnitData(id))
        .filter((u): u is UnitData => isObservedLivingUnit(u) && !isOwnedByNeutral(u));

    const intel = game.getPlayers ? updateEnemyIntel(game, playerName) : undefined;
    const knownBuildings = intel ? [...intel.buildings.values()].sort((a, b) => a.id - b.id) : [];

    type RawNode = {
        id: number;
        x: number;
        y: number;
        vx: number;
        vy: number;
        isTank: boolean;
        isAa: boolean;
        isInf: boolean;
        isTower: boolean;
        isHarv: boolean;
        cp: number;
        aaCp: number;
    };

    const nodes: RawNode[] = [];
    const seenIds = new Set<number>();

    for (const e of visibleEnemies) {
        seenIds.add(e.id);
        const isBldg = (e.type as any) === ObjectType.Building || e.rules?.type === ObjectType.Building;
        if (isBldg) {
            if (!isArmedEnemyStructure(e)) continue;
            const heavy = ["GTGCAN", "TESLA", "ATESLA"].includes(e.name);
            const isAaTower = e.name === "NAFLAK" || e.name === "NASAM";
            nodes.push({
                id: e.id,
                x: e.tile.rx,
                y: e.tile.ry,
                vx: 0,
                vy: 0,
                isTank: false,
                isAa: isAaTower,
                isInf: false,
                isTower: !isAaTower,
                isHarv: false,
                cp: isAaTower ? 15 : e.name === "GTGCAN" ? 195 : heavy ? 145 : 65,
                aaCp: isAaTower ? 95 : 0,
            });
            continue;
        }
        const isHarv = Boolean(e.rules?.harvester);
        if (!isHarv && !e.rules?.isSelectableCombatant) continue;
        const isVeh = (e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle;
        const isInf = (e.type as any) === ObjectType.Infantry || e.rules?.type === ObjectType.Infantry;
        const isAa = ["HTK", "FV", "FLAKT", "JUMPJET"].includes(e.name);
        const tracked = intel?.mobileUnits.get(e.id);
        nodes.push({
            id: e.id,
            x: e.tile.rx,
            y: e.tile.ry,
            vx: tracked?.vx ?? 0,
            vy: tracked?.vy ?? 0,
            isTank: isVeh && !isHarv,
            isAa,
            isInf,
            isTower: false,
            isHarv,
                cp: isHarv ? 22 : unitLanchesterPower(e.name, e.type as any, e.veteranLevel ?? 0, 1, true),
            aaCp: isAa ? 60 : e.name === "APOC" ? 55 : 0,
        });
    }

    // Include freshly remembered unseen enemy mobile units (<= 420 ticks old) & armed buildings
    if (intel) {
        for (const b of knownBuildings) {
            if (seenIds.has(b.id) || !b.isArmedDefense) continue;
            const heavy = ["GTGCAN", "TESLA", "ATESLA"].includes(b.name);
            const isAaTower = b.name === "NAFLAK" || b.name === "NASAM";
            nodes.push({
                id: b.id,
                x: b.tile.rx,
                y: b.tile.ry,
                vx: 0,
                vy: 0,
                isTank: false,
                isAa: isAaTower,
                isInf: false,
                isTower: !isAaTower,
                isHarv: false,
                cp: isAaTower ? 15 : b.name === "GTGCAN" ? 195 : heavy ? 145 : 65,
                aaCp: isAaTower ? 95 : 0,
            });
        }
        for (const u of intel.mobileUnits.values()) {
            if (seenIds.has(u.id)) continue;
            const age = tick - u.lastSeenTick;
            if (age > 420) continue;
            const decay = age <= 90 ? 0.92 : 0.72;
            const isVeh = u.type === ObjectType.Vehicle || u.rules?.type === ObjectType.Vehicle;
            const isInf = u.type === ObjectType.Infantry || u.rules?.type === ObjectType.Infantry;
            const isAa = ["HTK", "FV", "FLAKT", "JUMPJET"].includes(u.name);
            nodes.push({
                id: u.id,
                x: u.tile.rx,
                y: u.tile.ry,
                vx: u.vx,
                vy: u.vy,
                isTank: isVeh,
                isAa,
                isInf,
                isTower: false,
                isHarv: false,
                cp: unitLanchesterPower(u.name, u.type, u.veteranLevel ?? 0, 1, true) * decay,
                aaCp: isAa ? 50 * decay : 0,
            });
        }
    }

    nodes.sort((a, b) => a.id - b.id);
    const visited = new Uint8Array(nodes.length);
    const clusters: SpatialEnemyCluster[] = [];

    for (let i = 0; i < nodes.length; i++) {
        if (visited[i]) continue;
        visited[i] = 1;
        const group = [nodes[i]];
        for (let h = 0; h < group.length; h++) {
            const cur = group[h];
            for (let j = i + 1; j < nodes.length; j++) {
                if (visited[j]) continue;
                const cand = nodes[j];
                if ((cur.x - cand.x) ** 2 + (cur.y - cand.y) ** 2 <= 13 * 13) {
                    visited[j] = 1;
                    group.push(cand);
                }
            }
        }
        const n = group.length;
        const cx = group.reduce((s, g) => s + g.x, 0) / n;
        const cy = group.reduce((s, g) => s + g.y, 0) / n;
        const centroid = new Vector2(cx, cy);
        let maxR = 4;
        for (const g of group) {
            const d = Math.hypot(g.x - cx, g.y - cy);
            if (d + 3 > maxR) maxR = d + 3;
        }
        clusters.push({
            id: `cluster_${group[0].id}`,
            centroid,
            radius: Math.min(18, maxR),
            tankCount: group.filter((g) => g.isTank).length,
            antiAirCount: group.filter((g) => g.isAa).length,
            infantryCount: group.filter((g) => g.isInf).length,
            towerCount: group.filter((g) => g.isTower).length,
            harvesterCount: group.filter((g) => g.isHarv).length,
            combatPower: group.reduce((s, g) => s + g.cp, 0),
            antiAirPower: group.reduce((s, g) => s + g.aaCp, 0),
            velocity: new Vector2(
                group.reduce((s, g) => s + g.vx, 0) / n,
                group.reduce((s, g) => s + g.vy, 0) / n,
            ),
            unitIds: group.map((g) => g.id),
        });
    }

    clusters.sort((a, b) => b.combatPower - a.combatPower || a.id.localeCompare(b.id));

    const enemyFactories: Vector2[] = [
        ...visibleEnemies
            .filter((e) => e.rules?.weaponsFactory)
            .map((e) => posOf(e)),
        ...knownBuildings
            .filter((b) => b.rules?.weaponsFactory && !visibleEnemies.some((e) => e.id === b.id))
            .map((b) => new Vector2(b.tile.rx, b.tile.ry)),
    ];

    const snap: TacticalSnapshot = {
        tick,
        clusters,
        enemyFactories,
        knownBuildings,
        visibleEnemies,
    };
    byPlayer.set(playerName, snap);
    return snap;
}

/**
 * Answer the 4 Pre-Engagement Questions (`RA2_1006_Strategy_Guide_v2.pdf` p.6 & `红警1006高手战术与AI规则.pdf` §3.4):
 * 1) How many enemy tanks & towers are at/near `targetPos`?
 * 2) How much enemy reinforcement will arrive from nearby clusters / War Factories within ~8s?
 * 3) Does our squad have proper Combined-Arms Escort (anti-infantry/dog cover + anti-air cover)?
 * 4) What is our exact continuous **Win Confidence `winConfidence` in `[0, 1]` (`几分把握`)**?
 */
export function evaluateEngagementConfidence(
    game: GameApi,
    playerName: string,
    squadUnits: UnitData[],
    targetPos: Vector2,
    engageRadius = 15,
): EngagementAssessment {
    const snap = getTacticalSnapshot(game, playerName);

    const coreTanks = squadUnits.filter((u) => ["HTNK", "MTNK", "APOC", "TNKD"].includes(u.name));
    const hasFrontScreen = coreTanks.length >= 2;
    const hasEscortCover = squadUnits.some((u) =>
        ["DOG", "ADOG", "HTK", "FV", "E1", "E2", "DESO", "SNIPE"].includes(u.name),
    );
    const hasAntiAirCover = squadUnits.some((u) => ["HTK", "FV", "APOC", "JUMPJET"].includes(u.name));

    let ourCombatPower = 0;
    for (const u of squadUnits) {
        const hpRatio = u.maxHitPoints > 0 ? u.hitPoints / u.maxHitPoints : 1;
        ourCombatPower += unitLanchesterPower(
            u.name,
            u.type as any,
            u.veteranLevel ?? 0,
            hpRatio,
            hasFrontScreen,
        );
    }

    // Combined-arms synergy bonus (`有狗/防空车掩护的装甲群不怕吸炮、不怕蜘蛛和飞兵白嫖!`)
    if (coreTanks.length >= 3 && hasEscortCover) {
        ourCombatPower *= 1.12;
    }

    let localEnemyPower = 0;
    let reinforcementPower = 0;
    let localEnemyTanks = 0;
    let enemyHasAirOrSpider = false;

    for (const c of snap.clusters) {
        const dist = c.centroid.distanceTo(targetPos);
        if (dist <= engageRadius + c.radius * 0.5) {
            localEnemyPower += c.combatPower;
            localEnemyTanks += c.tankCount;
        } else if (dist <= engageRadius + 18) {
            // Neighboring enemy cluster that can reinforce within ~6-8 seconds
            const closing =
                (targetPos.x - c.centroid.x) * c.velocity.x + (targetPos.y - c.centroid.y) * c.velocity.y > 0;
            const weight = closing ? 0.72 : 0.42;
            reinforcementPower += c.combatPower * weight;
            localEnemyTanks += Math.round(c.tankCount * weight);
        }
    }

    // Account for enemy War Factory Defender's Advantage if fighting right on top of their factory exit!
    for (const wfPos of snap.enemyFactories) {
        const dWf = wfPos.distanceTo(targetPos);
        if (dWf <= 18) {
            reinforcementPower += 85;
        }
    }

    for (const e of snap.visibleEnemies) {
        if (
            (e.zone === ZoneType.Air || e.name === "DRON") &&
            posOf(e).distanceTo(targetPos) <= 18
        ) {
            enemyHasAirOrSpider = true;
            break;
        }
    }
    if (enemyHasAirOrSpider && !hasAntiAirCover) {
        // Unescorted tanks facing air/spiders suffer severe attrition!
        ourCombatPower *= 0.76;
    }

    // Terrain elevation modifier at target engagement area
    if (game.mapApi?.getTile && squadUnits.length > 0) {
        const squadCenter = new Vector2(
            squadUnits.reduce((s, u) => s + u.tile.rx, 0) / squadUnits.length,
            squadUnits.reduce((s, u) => s + u.tile.ry, 0) / squadUnits.length,
        );
        const ourField = sampleBattlefieldAt(game, playerName, squadCenter.x, squadCenter.y);
        const tgtField = sampleBattlefieldAt(game, playerName, targetPos.x, targetPos.y);
        if (ourField.highGroundBonus > tgtField.highGroundBonus + 4) {
            ourCombatPower *= 1.12;
        } else if (tgtField.highGroundBonus > ourField.highGroundBonus + 4) {
            localEnemyPower *= 1.14;
        }
    }

    const totalExpectedEnemy = localEnemyPower + reinforcementPower * 0.65;
    // Lanchester sigmoid-like confidence:
    // - 0 enemy power -> 0.96 confidence
    // - Equal power (1.0x) -> 0.50 confidence (`五成把握 -> 拉扯不硬冲`)
    // - 1.35x power advantage -> 0.71 confidence (`七成以上把握 -> 坚决吃掉`)
    // - 0.75x power deficit -> 0.36 confidence (`不足四成 -> 果断走安全路线撤`)
    let winConfidence = 0.96;
    if (totalExpectedEnemy > 1) {
        const sqOur = ourCombatPower ** 1.35;
        const sqEnemy = totalExpectedEnemy ** 1.35;
        winConfidence = sqOur / (sqOur + sqEnemy);
    }

    const verdict: EngagementAssessment["verdict"] =
        winConfidence >= 0.66
            ? "decisive_engage"
            : winConfidence >= 0.44
              ? "standoff_kite"
              : "retreat_avoid";

    return {
        winConfidence,
        ourCombatPower,
        localEnemyPower,
        reinforcementPower,
        localEnemyTanks,
        hasEscortCover,
        hasAntiAirCover,
        verdict,
    };
}

function findPassableGroundNear(
    game: GameApi,
    rx: number,
    ry: number,
    speedType = SpeedType.Track,
    maxR = 6,
): Tile | undefined {
    if (!game.mapApi?.getTile || !game.mapApi?.isPassableTile) return undefined;
    for (let r = 0; r <= maxR; r++) {
        for (let dx = -r; dx <= r; dx++) {
            for (let dy = -r; dy <= r; dy++) {
                if (r > 0 && Math.abs(dx) !== r && Math.abs(dy) !== r) continue;
                const t = game.mapApi.getTile(rx + dx, ry + dy);
                if (!t || game.mapApi.hasBridgeOnTile?.(t)) continue;
                if (game.mapApi.isPassableTile(t, speedType, false, false)) {
                    return t;
                }
            }
        }
    }
    return undefined;
}

function isCorridorLegReachable(game: GameApi, from: Tile, to: Tile, speedType = SpeedType.Track): boolean {
    if (!game.mapApi?.findPath) return true;
    const path = game.mapApi.findPath(
        speedType,
        { tile: from, onBridge: false },
        { tile: to, onBridge: false },
        { bestEffort: false, maxExpandedNodes: 3072, excludeNodes: (node: { onBridge?: boolean }) => Boolean(node.onBridge) },
    );
    return path.length > 0 && path.some((n) => n.tile.rx === to.rx && n.tile.ry === to.ry);
}

/**
 * Score transit danger along segment `A -> B` against all enemy clusters & static defense arcs!
 */
export function evaluateSegmentClusterDanger(
    game: GameApi,
    playerName: string,
    from: Vector2,
    to: Vector2,
    ignoreTargetPos?: Vector2,
): number {
    const snap = getTacticalSnapshot(game, playerName);
    const corridor = evaluateCorridorPotential(game, playerName, from, to, 4);
    let risk = corridor.totalThreat * 0.9 + corridor.totalMomentum * 1.2 - corridor.meanHighGround * 1.2;

    const steps = Math.max(2, Math.min(8, Math.ceil(from.distanceTo(to) / 6)));
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const px = from.x + (to.x - from.x) * t;
        const py = from.y + (to.y - from.y) * t;
        const pt = new Vector2(px, py);
        if (ignoreTargetPos && pt.distanceTo(ignoreTargetPos) <= 8) continue;

        for (const c of snap.clusters) {
            if (ignoreTargetPos && c.centroid.distanceTo(ignoreTargetPos) <= 9) continue;
            const d = pt.distanceTo(c.centroid);
            const dangerR = c.radius + (c.towerCount > 0 ? 10 : 7);
            if (d <= dangerR) {
                risk += ((dangerR + 1 - d) / (dangerR + 1)) * c.combatPower * 0.85;
            }
        }
    }
    return Math.max(0, risk);
}

/**
 * Attack Corridor Planner (`走哪条路线进攻`):
 * Evaluates 5 candidate geometric routes (`Direct`, `Left Flank`, `Right Flank`, `Wide Left`, `Wide Right`)
 * and returns the lowest-threat, path-verified waypoint chain that skirts around enemy tank balls & Grand Cannons!
 */
export function planAttackCorridor(
    game: GameApi,
    playerName: string,
    origin: Vector2,
    destination: Vector2,
    preferFlankAwayFrom?: Vector2,
    speedType = SpeedType.Track,
): TacticalCorridor {
    const dist = origin.distanceTo(destination);
    if (dist <= 14 || !game.mapApi?.getTile || !game.mapApi?.isPassableTile) {
        return { waypoints: [destination.clone()], totalRisk: 0, isSafe: true };
    }

    const startTile = findPassableGroundNear(game, Math.round(origin.x), Math.round(origin.y), speedType, 5);
    const endTile = findPassableGroundNear(game, Math.round(destination.x), Math.round(destination.y), speedType, 5);
    if (!startTile || !endTile) {
        return { waypoints: [destination.clone()], totalRisk: 0, isSafe: true };
    }
    const endVec = new Vector2(endTile.rx, endTile.ry);

    const axis = endVec.clone().sub(origin);
    const dir = axis.clone().multiplyScalar(1 / Math.max(1, axis.length()));
    const perpL = new Vector2(-dir.y, dir.x);
    const perpR = new Vector2(dir.y, -dir.x);

    const mapSize = game.mapApi.getRealMapSize?.() ?? { width: 100, height: 100 };
    const clampX = (x: number) => Math.max(4, Math.min(mapSize.width - 5, Math.round(x)));
    const clampY = (y: number) => Math.max(4, Math.min(mapSize.height - 5, Math.round(y)));

    const candidates: TacticalCorridor[] = [];

    // Option 0: Direct route (only if not explicitly flanking away from Main Front)
    if (!preferFlankAwayFrom && isCorridorLegReachable(game, startTile, endTile, speedType)) {
        const directRisk = evaluateSegmentClusterDanger(game, playerName, origin, endVec, endVec);
        candidates.push({
            waypoints: [endVec],
            totalRisk: directRisk,
            isSafe: directRisk < 180,
        });
    }

    // Options 1..4: Left/Right narrow (14 tiles) and wide (24 tiles) curved corridors
    for (const perp of [perpL, perpR]) {
        for (const offset of [15, 25]) {
            const wp1Raw = origin.clone().add(axis.clone().multiplyScalar(0.38)).add(perp.clone().multiplyScalar(offset));
            const wp2Raw = origin.clone().add(axis.clone().multiplyScalar(0.76)).add(perp.clone().multiplyScalar(offset * 0.75));
            const t1 = findPassableGroundNear(game, clampX(wp1Raw.x), clampY(wp1Raw.y), speedType, 6);
            const t2 = findPassableGroundNear(game, clampX(wp2Raw.x), clampY(wp2Raw.y), speedType, 6);
            if (!t1 || !t2) continue;
            if (!isCorridorLegReachable(game, startTile, t1, speedType)) continue;
            if (!isCorridorLegReachable(game, t1, t2, speedType)) continue;
            if (!isCorridorLegReachable(game, t2, endTile, speedType)) continue;

            const wp1 = new Vector2(t1.rx, t1.ry);
            const wp2 = new Vector2(t2.rx, t2.ry);
            let risk =
                evaluateSegmentClusterDanger(game, playerName, origin, wp1, endVec) +
                evaluateSegmentClusterDanger(game, playerName, wp1, wp2, endVec) +
                evaluateSegmentClusterDanger(game, playerName, wp2, endVec, endVec) +
                offset * 0.45; // Mild distance penalty so we only detour when direct path is dangerous or flanking!

            if (preferFlankAwayFrom) {
                const sep = Math.min(wp1.distanceTo(preferFlankAwayFrom), wp2.distanceTo(preferFlankAwayFrom));
                risk -= Math.min(90, sep * 3.2);
            }

            candidates.push({
                waypoints: [wp1, wp2, endVec],
                totalRisk: risk,
                isSafe: risk < 210,
            });
            break;
        }
    }

    if (candidates.length === 0) {
        return { waypoints: [endVec], totalRisk: 999, isSafe: false };
    }
    candidates.sort((a, b) => a.totalRisk - b.totalRisk);
    return candidates[0];
}

/**
 * Safe Retreat Corridor Planner (`走哪条路线撤退`):
 * Never orders retreating units straight through an enemy tank cluster or tower arc!
 * Evaluates direct retreat vs lateral peel-around-threat waypoints back toward `safeAnchor`,
 * returning the immediate next safe retreat waypoint.
 */
export function planRetreatCorridor(
    game: GameApi,
    playerName: string,
    squadCenter: Vector2,
    safeAnchor: Vector2,
    speedType = SpeedType.Track,
): TacticalCorridor {
    const dist = squadCenter.distanceTo(safeAnchor);
    if (dist <= 6 || !game.mapApi?.getTile || !game.mapApi?.isPassableTile) {
        return { waypoints: [safeAnchor.clone()], totalRisk: 0, isSafe: true };
    }

    const startTile = findPassableGroundNear(game, Math.round(squadCenter.x), Math.round(squadCenter.y), speedType, 4);
    const homeTile = findPassableGroundNear(game, Math.round(safeAnchor.x), Math.round(safeAnchor.y), speedType, 5);
    if (!startTile || !homeTile) {
        return { waypoints: [safeAnchor.clone()], totalRisk: 0, isSafe: true };
    }
    const homeVec = new Vector2(homeTile.rx, homeTile.ry);

    const snap = getTacticalSnapshot(game, playerName);
    // Find nearest threatening enemy cluster within 14 tiles of squadCenter
    const immediateThreat = snap.clusters
        .filter((c) => c.combatPower >= 60 && c.centroid.distanceTo(squadCenter) <= 15)
        .sort((a, b) => a.centroid.distanceTo(squadCenter) - b.centroid.distanceTo(squadCenter))[0];

    const mapSize = game.mapApi.getRealMapSize?.() ?? { width: 100, height: 100 };
    const clampX = (x: number) => Math.max(4, Math.min(mapSize.width - 5, Math.round(x)));
    const clampY = (y: number) => Math.max(4, Math.min(mapSize.height - 5, Math.round(y)));

    const options: TacticalCorridor[] = [];

    // Candidate 0: Direct retreat to safeAnchor (penalized heavily if an enemy cluster sits on the line!)
    if (isCorridorLegReachable(game, startTile, homeTile, speedType)) {
        const directRisk = evaluateSegmentClusterDanger(game, playerName, squadCenter, homeVec);
        options.push({
            waypoints: [homeVec],
            totalRisk: directRisk,
            isSafe: directRisk < 120,
        });
    }

    // Candidates 1..4: Peel away from `immediateThreat` AND curve laterally around any blocking enemy cluster!
    const toHome = homeVec.clone().sub(squadCenter);
    const dirHome = toHome.clone().multiplyScalar(1 / Math.max(1, toHome.length()));
    const awayFromThreat = immediateThreat
        ? squadCenter.clone().sub(immediateThreat.centroid)
        : dirHome.clone();
    if (awayFromThreat.length() > 0.1) {
        awayFromThreat.multiplyScalar(1 / awayFromThreat.length());
    }

    const escapeDirs: Vector2[] = [
        awayFromThreat.clone().add(dirHome).multiplyScalar(0.5),
        new Vector2(-dirHome.y, dirHome.x).add(dirHome.clone().multiplyScalar(0.7)),
        new Vector2(dirHome.y, -dirHome.x).add(dirHome.clone().multiplyScalar(0.7)),
        awayFromThreat,
    ];

    for (const rawV of escapeDirs) {
        const len = rawV.length();
        if (len < 0.05) continue;
        const v = rawV.clone().multiplyScalar(1 / len);
        const stepDist = Math.min(14, Math.max(8, dist * 0.45));
        const wpRaw = squadCenter.clone().add(v.multiplyScalar(stepDist));
        const wpTile = findPassableGroundNear(game, clampX(wpRaw.x), clampY(wpRaw.y), speedType, 5);
        if (!wpTile) continue;
        if (!isCorridorLegReachable(game, startTile, wpTile, speedType)) continue;
        if (!isCorridorLegReachable(game, wpTile, homeTile, speedType)) continue;

        const wp = new Vector2(wpTile.rx, wpTile.ry);
        const leg1Risk = evaluateSegmentClusterDanger(game, playerName, squadCenter, wp);
        const leg2Risk = evaluateSegmentClusterDanger(game, playerName, wp, homeVec);
        const totalRisk = leg1Risk * 1.4 + leg2Risk * 0.8 + stepDist * 0.3;
        options.push({
            waypoints: [wp, homeVec],
            totalRisk,
            isSafe: leg1Risk < 90,
        });
    }

    if (options.length === 0) {
        return { waypoints: [homeVec], totalRisk: 500, isSafe: false };
    }
    options.sort((a, b) => a.totalRisk - b.totalRisk);
    return options[0];
}
