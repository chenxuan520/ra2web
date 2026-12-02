import { isObservedLivingUnit } from "./observedUnit";
import { GameApi, ObjectType, SpeedType, TechnoRules, UnitData, Vector2 } from "../../../game-api";
import { isOwnedByNeutral } from "./utils";
import { estimatedDefenseRange, isArmedEnemyStructure, RememberedEnemyBuilding } from "./enemyIntel";
import { getTacticalSnapshot, SpatialEnemyCluster } from "./tacticalPlanner";

const posOf = (u: { tile: { rx: number; ry: number } }) => new Vector2(u.tile.rx, u.tile.ry);

export type StrategicPosture =
    | "recon_and_develop"      // Enemy not yet scouted -> uncover enemy base ASAP while building balanced core
    | "rush_punish_greed"      // Enemy built 0-1 tanks / greedy multi-refinery / naked air-or-tech -> immediate fast tank punish!
    | "siege_tech_vs_turtle"   // Enemy fortified chokes with >=2 towers / Grand Cannon / Tesla -> contain expansions + rush Siege Tech!
    | "dynamic_multithread";   // Balanced opposing armies -> 3-thread Standoff-Kite + Flank Raid + Backdoor Heist!

export interface BackdoorVulnerability {
    buildingId: number;
    buildingName: string;
    pos: Vector2;
    foundation: { width: number; height: number };
    rules: TechnoRules;
    /** Higher = more undefended & exposed (`<= 0` means guarded by dogs/bunkers/tanks -> DO NOT waste Engineer!) */
    weaknessScore: number;
}

export interface WeakAttackSector {
    /** Recommended soft-spot target position (exposed Power Plant / unguarded Refinery / least-defended side of enemy base) */
    focusPos: Vector2;
    targetId?: number;
    /** Approach angle away from enemy static towers & enemy tank ball */
    approachDir: Vector2;
    sectorScore: number;
}

export interface OpponentDoctrineProfile {
    tick: number;
    doctrine: StrategicPosture;
    doctrineLockedUntil: number;
    enemyBaseKnown: boolean;
    enemyBaseCenter?: Vector2;
    enemyFactoryKnown: boolean;
    /** True when enemy base perimeter still has shrouded blind spots or zero seen enemy structures */
    needsUrgentRecon: boolean;
    enemyTankCount: number;
    enemyMinerCount: number;
    enemyRefineryCount: number;
    enemyFactoryCount: number;
    enemyHeavyTowerCount: number;
    enemyTotalTowerCount: number;
    enemyHasGapGenerator: boolean;
    enemyCenterExpanded: boolean;
    /** Ranked list of enemy buildings that lack anti-infantry / dog / bunker protection (`哪里薄弱没防偷就去偷哪里!`) */
    undefendedHeistTargets: BackdoorVulnerability[];
    /** Weakest sector of the enemy base considering BOTH building layout AND live enemy tank positions! */
    weakestAttackSector?: WeakAttackSector;
}

const doctrineByGame = new WeakMap<GameApi, Map<string, OpponentDoctrineProfile>>();

/**
 * Opponent-Centric Reactive Doctrine Engine (`以敌为师、看菜下碟全息博弈大脑`):
 *
 * Replaces blind fixed-timer build/attack scripts ("闭门造车") with live opponent-driven decisions:
 * 1. **Opponent 0-Tank / Greedy Economy / Center-Expand Punish (`rush_punish_greed`)**:
 *    Scouted enemy base has `<= 1` combat vehicle and `0` armed defenses (`e.g. greedy miners, naked Airforce/Lab, MCV walk`)
 *    -> unlocks immediate `2–3` tank fast pressure & pauses slow greed so we punish their vacuum immediately!
 * 2. **Opponent Fortified Turtle Counter (`siege_tech_vs_turtle`)**:
 *    Enemy has `>= 2` defensive structures/garrisons or `>= 1` heavy tower (`GTGCAN`, `TESLA`, `ATESLA`)
 *    -> forbids suiciding tanks into towers, prioritizes map resource containment, and accelerates Siege Tech
 *       (`SREF` Prism, `V3` Launcher, `BEAG`/`ORCA` power-cut air strikes, `NAIRON` Iron Curtain)!
 * 3. **Backdoor Anti-Steal Vulnerability Scanner (`undefendedHeistTargets`)**:
 *    Inspects every known enemy ConYard / War Factory / Tech Lab / Expansion Refinery for nearby Dogs, Pillboxes,
 *    Sentry Guns, Walls, and parked Tanks -> ONLY launches `ArmoredHeist` when a real unguarded gap exists!
 * 4. **Base Layout & Live Tank-Pull Weak-Sector Finder (`weakestAttackSector`)**:
 *    Finds the exact side of the enemy base where Power Plants / Refineries sit exposed AND where the opponent
 *    just pulled their tank cluster away from!
 */
export function evaluateOpponentDoctrine(game: GameApi, playerName: string): OpponentDoctrineProfile {
    let byPlayer = doctrineByGame.get(game);
    if (!byPlayer) {
        byPlayer = new Map();
        doctrineByGame.set(game, byPlayer);
    }
    const tick = game.getCurrentTick();
    const prev = byPlayer.get(playerName);
    if (prev && prev.tick === tick) {
        return prev;
    }

    const snap = getTacticalSnapshot(game, playerName);
    const knownBuildings = snap.knownBuildings;
    const visEnemies = snap.visibleEnemies;

    const enemyBaseKnown = knownBuildings.length > 0 || visEnemies.some((e) => (e.type as any) === ObjectType.Building);
    const enemyFactoryKnown =
        knownBuildings.some((b) => b.rules?.weaponsFactory) ||
        visEnemies.some((e) => Boolean(e.rules?.weaponsFactory));

    const enemyTankCount = snap.clusters.reduce((s, c) => s + c.tankCount, 0);
    const enemyMinerCount = visEnemies.filter((e) => e.rules?.harvester).length;
    const enemyRefineryCount = knownBuildings.filter((b) => b.rules?.refinery).length;
    const enemyFactoryCount = knownBuildings.filter((b) => b.rules?.weaponsFactory).length;

    const heavyTowerNames = new Set(["GTGCAN", "TESLA", "ATESLA"]);
    const enemyHeavyTowerCount = knownBuildings.filter((b) => heavyTowerNames.has(b.name)).length;
    const enemyTotalTowerCount = knownBuildings.filter((b) => b.isArmedDefense).length;
    const enemyHasGapGenerator = knownBuildings.some((b) => b.name === "GAGAP");

    // Compute enemy base centroid & check if enemy relocated/expanded far toward map center (`重后拉中`)
    let enemyBaseCenter: Vector2 | undefined;
    if (knownBuildings.length > 0) {
        const conYard = knownBuildings.find((b) => b.rules?.constructionYard) ?? knownBuildings[0];
        enemyBaseCenter = new Vector2(conYard.tile.rx, conYard.tile.ry);
    }

    const myStart = game.getPlayerData?.(playerName)?.startLocation ?? new Vector2(20, 20);
    const spawns = game.mapApi?.getStartingLocations?.() ?? [];
    const enemyLikelySpawns = spawns.filter((sp) => sp.distanceTo(myStart) > 12);
    const enemyCenterExpanded = Boolean(
        enemyBaseCenter &&
            enemyLikelySpawns.length > 0 &&
            knownBuildings.some((b) => {
                if (!b.rules?.refinery && !b.rules?.constructionYard) return false;
                const bp = new Vector2(b.tile.rx, b.tile.ry);
                const minSpawnDist = Math.min(...enemyLikelySpawns.map((sp) => sp.distanceTo(bp)));
                return minSpawnDist >= 26;
            }),
    );

    // Check whether we still have critical blind spots around the enemy base (`不知道对手在干嘛 -> 必须补视野!`)
    let needsUrgentRecon = !enemyBaseKnown || (!enemyFactoryKnown && tick >= 1800) || enemyHasGapGenerator;
    if (!needsUrgentRecon && enemyBaseCenter && game.mapApi?.getTile && game.mapApi?.isVisibleTile) {
        let shroudedRingSamples = 0;
        for (const [dx, dy] of [
            [12, 0], [-12, 0], [0, 12], [0, -12],
            [9, 9], [-9, 9], [9, -9], [-9, -9],
        ]) {
            const t = game.mapApi.getTile(Math.round(enemyBaseCenter.x + dx), Math.round(enemyBaseCenter.y + dy));
            if (t && !game.mapApi.isVisibleTile(t, playerName)) {
                shroudedRingSamples++;
            }
        }
        if (shroudedRingSamples >= 3) {
            needsUrgentRecon = true;
        }
    }

    // === Scan Enemy Core Buildings for Anti-Steal Vulnerabilities (`哪里薄弱没防偷`) ===
    const antiInfGuards = visEnemies.filter((e) =>
        ["DOG", "ADOG", "GAPILL", "NALASR", "E1", "E2", "HTK", "FV", "DESO", "SNIPE", "TANY"].includes(e.name) ||
        isArmedEnemyStructure(e),
    );
    const enemyMobileTanks = visEnemies.filter(
        (e) =>
            ((e.type as any) === ObjectType.Vehicle || e.rules?.type === ObjectType.Vehicle) &&
            e.rules?.isSelectableCombatant &&
            !e.rules?.harvester,
    );

    const undefendedHeistTargets: BackdoorVulnerability[] = [];
    const seenTargetIds = new Set<number>();
    const allCandidateStructs: {
        id: number;
        name: string;
        tile: { rx: number; ry: number };
        foundation: { width: number; height: number };
        rules: TechnoRules;
    }[] = [];

    for (const e of visEnemies) {
        if ((e.type as any) !== ObjectType.Building || !e.rules?.capturable || e.garrisonUnitCount) continue;
        if (e.rules.constructionYard || e.rules.weaponsFactory || e.name === "GATECH" || e.name === "NATECH" || e.rules.refinery) {
            seenTargetIds.add(e.id);
            allCandidateStructs.push({
                id: e.id,
                name: e.name,
                tile: e.tile,
                foundation: e.foundation ?? { width: 3, height: 3 },
                rules: e.rules,
            });
        }
    }
    for (const b of knownBuildings) {
        if (seenTargetIds.has(b.id) || !b.rules?.capturable) continue;
        if (b.rules.constructionYard || b.rules.weaponsFactory || b.name === "GATECH" || b.name === "NATECH") {
            allCandidateStructs.push({
                id: b.id,
                name: b.name,
                tile: b.tile,
                foundation: b.foundation,
                rules: b.rules,
            });
        }
    }

    for (const st of allCandidateStructs) {
        const fw = st.foundation.width ?? 3;
        const fh = st.foundation.height ?? 3;
        const center = new Vector2(st.tile.rx + fw / 2, st.tile.ry + fh / 2);
        if (center.distanceTo(myStart) < 18) continue;

        let baseVal = st.rules.constructionYard
            ? 145
            : st.rules.weaponsFactory
              ? 135
              : st.name === "GATECH" || st.name === "NATECH"
                ? 115
                : 85;

        // Check enemy dogs, bunkers, towers, and parked tanks within guard range!
        let guardPenalty = 0;
        for (const g of antiInfGuards) {
            const d = posOf(g).distanceTo(center);
            if ((g.name === "DOG" || g.name === "ADOG") && d <= 8.5) guardPenalty += 75;
            else if ((g.name === "GAPILL" || g.name === "NALASR") && d <= 9.5) guardPenalty += 110;
            else if (isArmedEnemyStructure(g) && d <= Math.max(8, estimatedDefenseRange(g, game) + 2)) guardPenalty += 95;
            else if (d <= 7.5) guardPenalty += 35;
        }
        for (const t of enemyMobileTanks) {
            const d = posOf(t).distanceTo(center);
            if (d <= 8.5) guardPenalty += 55;
            else if (d <= 13) guardPenalty += 20;
        }
        for (const kb of knownBuildings) {
            if (!kb.isArmedDefense) continue;
            const d = new Vector2(kb.tile.rx, kb.tile.ry).distanceTo(center);
            const r = kb.name === "GTGCAN" ? 16 : 8.5;
            if (d <= r) guardPenalty += 95;
        }

        // Verify at least 1 passable un-walled adjacent tile exists around the building!
        let openPerimeterTiles = 0;
        if (game.mapApi?.getTile && game.mapApi?.isPassableTile) {
            for (let dx = -1; dx <= fw; dx++) {
                for (let dy = -1; dy <= fh; dy++) {
                    if (dx >= 0 && dx < fw && dy >= 0 && dy < fh) continue;
                    const tile = game.mapApi.getTile(st.tile.rx + dx, st.tile.ry + dy);
                    if (tile && game.mapApi.isPassableTile(tile, SpeedType.Foot, false, true)) {
                        openPerimeterTiles++;
                    }
                }
            }
        } else {
            openPerimeterTiles = 4;
        }
        if (openPerimeterTiles === 0) continue; // Completely walled-in -> NEVER waste an Engineer!

        const weaknessScore = baseVal - guardPenalty;
        if (weaknessScore > 25) {
            undefendedHeistTargets.push({
                buildingId: st.id,
                buildingName: st.name,
                pos: center,
                foundation: st.foundation,
                rules: st.rules,
                weaknessScore,
            });
        }
    }
    undefendedHeistTargets.sort((a, b) => b.weaknessScore - a.weaknessScore || a.buildingId - b.buildingId);

    // === Scan Enemy Base Layout + Live Tank Positions for Weakest Attack Sector (`看对手摆位与拉坦选进攻方向!`) ===
    let weakestAttackSector: WeakAttackSector | undefined;
    const allEnemyStructures: { id: number; name: string; pos: Vector2; rules: TechnoRules; isDef: boolean }[] = [];
    const seenS = new Set<number>();
    for (const e of visEnemies) {
        if ((e.type as any) !== ObjectType.Building) continue;
        seenS.add(e.id);
        allEnemyStructures.push({
            id: e.id,
            name: e.name,
            pos: posOf(e),
            rules: e.rules,
            isDef: isArmedEnemyStructure(e),
        });
    }
    for (const b of knownBuildings) {
        if (seenS.has(b.id)) continue;
        allEnemyStructures.push({
            id: b.id,
            name: b.name,
            pos: new Vector2(b.tile.rx, b.tile.ry),
            rules: b.rules,
            isDef: b.isArmedDefense,
        });
    }

    const armedEnemyTowers = allEnemyStructures.filter((s) => s.isDef);
    const hasPoweredEnemyTowers = armedEnemyTowers.some((s) => ["GTGCAN", "TESLA", "ATESLA", "NASAM", "NAFLAK"].includes(s.name));

    for (const s of allEnemyStructures) {
        if (s.isDef) continue;
        const isPower = (s.rules?.power ?? 0) > 0;
        const isRef = Boolean(s.rules?.refinery);
        const isWf = Boolean(s.rules?.weaponsFactory);
        const isLab = s.name === "GATECH" || s.name === "NATECH";

        let value = isWf ? 132 : isRef ? 122 : isPower ? (hasPoweredEnemyTowers ? 165 : 90) : isLab ? 110 : 75;

        // Penalize heavily if covered by enemy static towers!
        for (const tw of armedEnemyTowers) {
            const r = tw.name === "GTGCAN" ? 16 : ["TESLA", "ATESLA"].includes(tw.name) ? 9.5 : 7.5;
            const d = s.pos.distanceTo(tw.pos);
            if (d <= r) value -= tw.name === "GTGCAN" ? 180 : 95;
        }

        // Penalize if an enemy tank cluster is currently parked on/moving toward this sector (`对手把坦克拉过去守的地方不硬撞，专打他拉空的那一侧!`)
        for (const c of snap.clusters) {
            if (c.tankCount === 0) continue;
            const projected = c.centroid.clone().add(c.velocity.clone().multiplyScalar(45));
            const dNow = s.pos.distanceTo(c.centroid);
            const dProj = s.pos.distanceTo(projected);
            const minD = Math.min(dNow, dProj);
            if (minD <= 16) {
                value -= ((17 - minD) / 17) * c.tankCount * 28;
            }
        }

        if (!weakestAttackSector || value > weakestAttackSector.sectorScore) {
            const baseAnchor = enemyBaseCenter ?? s.pos;
            const outVec = s.pos.clone().sub(baseAnchor);
            const approachDir =
                outVec.length() > 1
                    ? outVec.multiplyScalar(1 / outVec.length())
                    : myStart.clone().sub(s.pos).multiplyScalar(1 / Math.max(1, myStart.distanceTo(s.pos)));
            weakestAttackSector = {
                focusPos: s.pos,
                targetId: s.id,
                approachDir,
                sectorScore: value,
            };
        }
    }

    // === Determine Global Opponent-Driven Strategic Posture (with 150-tick Hysteresis per PDF §1.3!) ===
    // Require LIVE visibility of >= 2 enemy buildings right now so stale shroud memory never hallucinates "0 enemy tanks"!
    const liveVisibleEnemyBuildings = visEnemies.filter(
        (e) => (e.type as any) === ObjectType.Building && !e.rules?.capturable,
    ).length + visEnemies.filter((e) => e.rules?.constructionYard || e.rules?.refinery || e.rules?.weaponsFactory).length;
    const visAntiTankInf = visEnemies.filter((e) => ["E1", "GGI", "DESO", "TANY"].includes(e.name)).length;
    const enemyGreedyOrNaked =
        enemyBaseKnown &&
        liveVisibleEnemyBuildings >= 2 &&
        tick <= 7200 &&
        enemyTankCount === 0 &&
        visAntiTankInf < 6 &&
        enemyTotalTowerCount === 0 &&
        (!enemyFactoryKnown || enemyMinerCount >= 3 || enemyCenterExpanded);

    const enemyFortifiedTurtle =
        enemyHeavyTowerCount >= 1 ||
        enemyTotalTowerCount >= 3;

    let rawDoctrine: StrategicPosture = "dynamic_multithread";
    if (!enemyBaseKnown && tick < 4500) {
        rawDoctrine = "recon_and_develop";
    } else if (enemyGreedyOrNaked) {
        rawDoctrine = "rush_punish_greed";
    } else if (enemyFortifiedTurtle) {
        rawDoctrine = "siege_tech_vs_turtle";
    }

    let finalDoctrine = rawDoctrine;
    let lockedUntil = prev?.doctrineLockedUntil ?? 0;
    if (prev && prev.doctrine !== rawDoctrine && tick < lockedUntil) {
        // Allow immediate preemption if enemy suddenly reveals heavy fortifications or if enemy base was just discovered!
        const urgentSwitch =
            rawDoctrine === "siege_tech_vs_turtle" ||
            (prev.doctrine === "recon_and_develop" && enemyBaseKnown);
        if (!urgentSwitch) {
            finalDoctrine = prev.doctrine;
        } else {
            lockedUntil = tick + 150;
        }
    } else if (!prev || prev.doctrine !== rawDoctrine) {
        lockedUntil = tick + 150;
    }

    const profile: OpponentDoctrineProfile = {
        tick,
        doctrine: finalDoctrine,
        doctrineLockedUntil: lockedUntil,
        enemyBaseKnown,
        enemyBaseCenter,
        enemyFactoryKnown,
        needsUrgentRecon,
        enemyTankCount,
        enemyMinerCount,
        enemyRefineryCount,
        enemyFactoryCount,
        enemyHeavyTowerCount,
        enemyTotalTowerCount,
        enemyHasGapGenerator,
        enemyCenterExpanded,
        undefendedHeistTargets,
        weakestAttackSector,
    };

    byPlayer.set(playerName, profile);
    return profile;
}
