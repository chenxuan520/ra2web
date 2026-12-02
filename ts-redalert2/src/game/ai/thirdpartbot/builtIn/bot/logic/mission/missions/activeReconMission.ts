import { GameApi, QueueType, SpeedType, UnitData, Vector2 } from "../../../../game-api";
import { MissionContext, SupabotContext } from "../../common/context";
import { DebugLogger } from "../../common/utils";
import { Mission, MissionAction, noop, releaseUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { issueBrutalScoutOrder } from "../../common/brutalScoutMicro";
import { evaluateOpponentDoctrine } from "../../common/opponentDoctrine";
import { getKnownEnemyDirections } from "../../common/knownEnemyDirections";

/**
 * Layer 1 Continuous Active Recon Mission (`眼观六路持续侦察状态机` — `红警1006高手战术与AI规则.pdf` §1.2 #3 & §5.2):
 *
 * Solves the "1 scout dog dies -> blind for the whole match" problem:
 * 1. Whenever `evaluateOpponentDoctrine` reports `needsUrgentRecon` (enemy base unknown, enemy War Factory unseen,
 *    enemy base perimeter still has shrouded quadrants, or enemy built a `GAGAP` Gap Generator!), dispatches a fast
 *    cheap scout (`DOG`/`ADOG`) along a tangential ring around candidate enemy spawns / enemy base perimeter!
 * 2. In mid/late game (`tick >= 5400`), periodically sweeps unrevealed expansion resource sectors (center gems,
 *    secondary spawns) so we catch enemy MCV center-walks (`重后拉中`) and hidden expansions immediately!
 * 3. Strictly bounded budget (`max 1 concurrent active recon dog`, `15s` cooldown after a scout death) so it NEVER
 *    spams or feeds dogs into Pillboxes!
 */
export class ActiveReconMission extends Mission {
    private currentTarget?: Vector2;
    private targetStartedAt = 0;
    private lastCommandAt = -Infinity;
    private nextRecruitAllowedAt = 1200;
    private hadScout = false;
    private failedTargets = new Map<string, number>();

    constructor(logger: DebugLogger) {
        super("activeRecon", logger);
    }

    getPriority(): number {
        return 64;
    }

    getGlobalDebugText(): string {
        return this.currentTarget
            ? `active recon -> (${this.currentTarget.x},${this.currentTarget.y})`
            : "active recon standby";
    }

    private pickNextReconWaypoint(game: GameApi, playerName: string, scoutPos: Vector2): Vector2 | undefined {
        if (!game.mapApi?.getTile || !game.mapApi?.isVisibleTile) return undefined;
        const tick = game.getCurrentTick();
        const playerData = game.getPlayerData(playerName);
        const home = playerData.startLocation ?? scoutPos;
        const doc = evaluateOpponentDoctrine(game, playerName);

        const isCandidateShroudedPassable = (rx: number, ry: number): Vector2 | undefined => {
            const key = `${Math.round(rx / 6)},${Math.round(ry / 6)}`;
            if (tick < (this.failedTargets.get(key) ?? -Infinity) + 1800) return undefined;
            for (let r = 0; r <= 4; r += 2) {
                for (let dx = -r; dx <= r; dx += 2) {
                    for (let dy = -r; dy <= r; dy += 2) {
                        const tx = Math.round(rx + dx);
                        const ty = Math.round(ry + dy);
                        const t = game.mapApi.getTile(tx, ty);
                        if (!t || game.mapApi.isVisibleTile(t, playerName)) continue;
                        if (game.mapApi.isPassableTile && !game.mapApi.isPassableTile(t, SpeedType.Foot, false, true)) continue;
                        return new Vector2(tx, ty);
                    }
                }
            }
            return undefined;
        };

        // Priority 1: Enemy base completely unknown -> check unrevealed enemy starting locations & approach flanks!
        if (!doc.enemyBaseKnown) {
            const dirs = getKnownEnemyDirections(game, playerData);
            const spawns = (game.mapApi.getStartingLocations?.() ?? []).filter((sp) => sp.distanceTo(home) > 15);
            for (const cand of [...dirs, ...spawns]) {
                const pt = isCandidateShroudedPassable(cand.x, cand.y);
                if (pt) return pt;
            }
        }

        // Priority 2: Enemy base found, but perimeter quadrants (`±13` tiles around enemy base) are still shrouded
        // -> sweep a 360-degree ring outside tower range to reveal their War Factory, Power Plants, Tech Lab & backdoor!
        if (doc.enemyBaseCenter) {
            const c = doc.enemyBaseCenter;
            const ringOffsets: [number, number][] = [
                [13, 0], [0, 13], [-13, 0], [0, -13],
                [10, 10], [-10, 10], [-10, -10], [10, -10],
                [18, 0], [0, 18], [-18, 0], [0, -18],
            ];
            const ringCandidates: Vector2[] = [];
            for (const [dx, dy] of ringOffsets) {
                const pt = isCandidateShroudedPassable(c.x + dx, c.y + dy);
                if (pt) ringCandidates.push(pt);
            }
            if (ringCandidates.length > 0) {
                ringCandidates.sort((a, b) => a.distanceTo(scoutPos) - b.distanceTo(scoutPos));
                return ringCandidates[0];
            }
        }

        // Priority 3: Mid/Late-game map center & secondary expansion watch (`防对手偷拉中路彩矿或偷开分基地!`)
        const mapSize = game.mapApi.getRealMapSize?.();
        if (mapSize && tick >= 3600) {
            const mid = new Vector2(Math.round(mapSize.width / 2), Math.round(mapSize.height / 2));
            const expansionPts = [
                mid,
                new Vector2(Math.round(mapSize.width * 0.25), Math.round(mapSize.height * 0.75)),
                new Vector2(Math.round(mapSize.width * 0.75), Math.round(mapSize.height * 0.25)),
                ...(game.mapApi.getStartingLocations?.() ?? []),
            ];
            const validExp: Vector2[] = [];
            for (const ep of expansionPts) {
                if (ep.distanceTo(home) < 22) continue;
                const pt = isCandidateShroudedPassable(ep.x, ep.y);
                if (pt) validExp.push(pt);
            }
            if (validExp.length > 0) {
                validExp.sort((a, b) => a.distanceTo(scoutPos) - b.distanceTo(scoutPos));
                return validExp[0];
            }
        }

        return undefined;
    }

    _onAiUpdate(context: MissionContext): MissionAction {
        if (context.difficulty !== "brutal") return noop();
        const { game, player } = context;
        const tick = game.getCurrentTick();
        if (tick < 2200) return noop(); // Let initial `ScoutingMission` & `PerimeterScoutMission` claim opening dogs at t=1200 first!

        const scouts = this.getUnitsOfTypes(game, "DOG", "ADOG").filter((u) => u.hitPoints > 0 && !u.isWarpedOut);
        if (scouts.length > 1) {
            return releaseUnits(scouts.slice(1).map((u) => u.id));
        }

        if (scouts.length > 0 && !this.hadScout) {
            this.hadScout = true;
        } else if (scouts.length === 0 && this.hadScout) {
            this.hadScout = false;
            // Scout died on current target -> mark sector on cooldown (`30s`) and wait `18s` before recruiting another dog!
            if (this.currentTarget) {
                const key = `${Math.round(this.currentTarget.x / 6)},${Math.round(this.currentTarget.y / 6)}`;
                this.failedTargets.set(key, tick);
                this.currentTarget = undefined;
            }
            this.nextRecruitAllowedAt = tick + 270;
        }

        const playerData = game.getPlayerData(player.name);
        const doc = evaluateOpponentDoctrine(game, player.name);

        if (scouts.length === 0) {
            if (tick < this.nextRecruitAllowedAt) return noop();
            // Recruit a replacement recon dog ONLY when we have blind spots (`needsUrgentRecon`) or unrevealed expansions!
            const probeTarget = this.pickNextReconWaypoint(game, player.name, playerData.startLocation ?? new Vector2(20, 20));
            if (!doc.needsUrgentRecon && !probeTarget) return noop();
            if (playerData.credits < 350) return noop();

            const availInf = player.production.getAvailableObjects(QueueType.Infantry);
            const dogRule = availInf.find((r) => r.name === "DOG" || r.name === "ADOG");
            if (!dogRule) return noop();

            const reqPrio = !doc.enemyBaseKnown ? 82 : doc.needsUrgentRecon ? 72 : 56;
            return requestUnits({ [dogRule.name]: reqPrio });
        }

        const dog = scouts[0];
        const dogPos = new Vector2(dog.tile.rx, dog.tile.ry);

        if (this.currentTarget) {
            const tile = game.mapApi.getTile(this.currentTarget.x, this.currentTarget.y);
            const revealed = !tile || (game.mapApi.isVisibleTile ? game.mapApi.isVisibleTile(tile, player.name) : true);
            const timedOut = tick - this.targetStartedAt > 360;
            if (revealed || dogPos.distanceTo(this.currentTarget) <= 3 || timedOut) {
                if (timedOut && !revealed) {
                    const key = `${Math.round(this.currentTarget.x / 6)},${Math.round(this.currentTarget.y / 6)}`;
                    this.failedTargets.set(key, tick);
                }
                this.currentTarget = undefined;
            }
        }

        if (!this.currentTarget) {
            this.currentTarget = this.pickNextReconWaypoint(game, player.name, dogPos);
            this.targetStartedAt = tick;
            if (!this.currentTarget) {
                // Entire enemy base & expansions revealed! Release dog back to `DogEscortMission`!
                this.nextRecruitAllowedAt = tick + 900;
                return releaseUnits([dog.id]);
            }
        }

        if (tick >= this.lastCommandAt + 18) {
            this.lastCommandAt = tick;
            issueBrutalScoutOrder(context, dog, this.currentTarget);
        }

        return noop();
    }
}

export function ensureActiveRecon(context: SupabotContext, missions: MissionController, logger: DebugLogger): void {
    if (context.difficulty === "brutal") {
        if (!missions.getMissions().some((m) => m instanceof ActiveReconMission)) {
            missions.addMission(new ActiveReconMission(logger));
        }
    }
}
