import { sp } from "../../../strategy/params";
import { isObservedLivingUnit } from "../../common/observedUnit";
import { GameApi, ObjectType, SpeedType, TechnoRules, UnitData, Vector2, ZoneType } from "../../../../game-api";
import { SideComposition } from "../../../strategy/compositionUtils";
import { countCoreTanks, readStrategicSituation } from "../../../strategy/nationalComposition";
import { getOpeningAirBudget } from "../../../strategy/openingAirBudget";
import { getBasicInfantryBudget, isSovietCountry } from "../../../strategy/basicInfantryBudget";
import { getKnownEnemyDirections } from "../../common/knownEnemyDirections";
import { MissionContext } from "../../common/context";
import { DebugLogger } from "../../common/utils";
import { Mission, releaseUnits, requestSpecificUnits, requestUnits } from "../mission";
import { MissionController } from "../missionController";
import { CombatSquad } from "./squads/combatSquad";
import { VehicleRepairMission } from "./vehicleRepairMission";
import {
    canCleanupCrippledEnemy, canEarlyRookiePressure, chooseBrutalStrategicObjective, evaluateBrutalLanchesterPower,
    evaluateMainFrontStandoffAndHysteresis, getBrutalEffectiveGiFloor, getBrutalFirstKirovPriority,
    getMemoryAdjustedEnemyCounts, isPassableGroundSearchTile, isSwarmDirectBaseAssault, observedSovietRecoveryEndTick,
    scaleBrutalUnitPowerByHealth, shouldAllowBrutalSupportRequest, shouldHoldGrizzlyAssaultAgainstRhinos, shouldHoldGrizzlyRazorBrawl, shouldHoldTrickleAssault,
    shouldKeepBrutalAirAssaultWhenDecimated, shouldLiftAirPlanTankCap, SOVIET_RECOVERY_ARMOR_COUNT,
} from "./brutalAssaultBrain";
import { isArmedEnemyStructure } from "../../common/enemyIntel";
import { findHarvesterRaidThreat } from "./minerEscortMission";
import { estimateLocalEngagement, getProtectedRally } from "./localEngagement";
import { getCriticalFactoryCaptureThreats } from "./captureDefense";
import { findPressureApproach, hasPressureArmorContact, isPressureCoreReady, isPressureStructure, type PressureApproach } from "./pressureObjective";

const TARGET_UPDATE_INTERVAL = 30;
const location = (unit: { tile: { rx: number; ry: number } }) => new Vector2(unit.tile.rx, unit.tile.ry);
const isCashOutpost = (rules: TechnoRules) => rules.capturable && rules.produceCashAmount > 0;

type PressureOperation = PressureApproach & { launched: number; progressAt: number; remaining: number };

/** Reinforce a persistent army instead of reserving every tank in a new incomplete wave. */
export class FieldArmyMission extends Mission {
    private squad?: CombatSquad;
    private attacking = false;
    private attackArea = new Vector2();
    private nextTargetCheck = 0;
    private targetId?: number;
    private interceptionTargetId?: number;
    private heldGroundContact?: { id: number; until: number };
    private pressure?: PressureOperation;
    private previousPressure?: { id: number; retryAt: number; stalled: boolean };
    private nextPressureRouteCheck = 0;
    private searchArea?: Vector2;
    private searchProgressAt = 0;
    private searchDistance = Infinity;
    private failedSearches = new Map<string, number>();
    private lastEnemyLocation?: Vector2;
    private sovietRecoveryEndTick?: number;
    private stuckDirKey = "";
    private stuckDirBestDist = Infinity;
    private stuckDirSince = 0;

    constructor(private plan: SideComposition | null, private controller: MissionController, logger: DebugLogger) { super("fieldArmy", logger); }

    setPlan(plan: SideComposition | null) { this.plan = plan; }
    getAttackArea() { return this.attackArea; }
    getInterceptionTargetId() { return this.interceptionTargetId; }
    isAttacking() { return this.attacking; }
    isPressureCore(id: number) { return this.pressure?.coreIds.has(id) ?? false; }
    getPriority(context: MissionContext) { return sp(context.game, context.player.name, 'assault.fieldArmyPriority'); }
    getGlobalDebugText() { return this.attacking ? "combined assault" : "building a mobile reserve"; }

    _onAiUpdate(context: MissionContext) {
        const { game, player, matchAwareness } = context;
        const tick = game.getCurrentTick();
        const playerData = game.getPlayerData(player.name);
        const s = readStrategicSituation(game, playerData);
        const units = this.getUnits(game);
        const mobileRoles = context.difficulty === "brutal" && isSovietCountry(playerData.country?.name);
        const factories = (s.own.GAWEAP ?? 0) + (s.own.NAWEAP ?? 0);
        if (mobileRoles && this.sovietRecoveryEndTick === undefined && factories > 0 && s.harvesters > 0) {
            // Record the opening once. Later scouting and resource depletion must not change the recovery window.
            this.sovietRecoveryEndTick = observedSovietRecoveryEndTick(game, player.name, playerData.startLocation);
        }
        const openingInfantry = context.difficulty === "brutal" && tick < sp(game, player.name, 'production.infantryOpeningEndTick') && s.harvesters > 0 && this.plan?.minimumUnits === sp(game, player.name, 'production.infantryOpeningMinCount') &&
            !!(this.plan.composition.E1 || this.plan.composition.E2);
        const misplaced = mobileRoles && !openingInfantry ? units.filter(unit => unit.name === "E2").map(unit => unit.id) : [];
        if (misplaced.length) return releaseUnits(misplaced);
        const fighting = context.difficulty === "brutal" && context.campaign
            ? units.filter(unit => unit.hasActiveParasite !== true) : units;
        const armor = fighting.filter(unit => ["MTNK", "HTNK", "MGTK", "APOC", "SREF"].includes(unit.name));
        const air = units.filter(unit => unit.zone === ZoneType.Air);
        const infantry = units.filter(unit => (unit.type as any) === ObjectType.Infantry);
        const enemies = game.getVisibleUnits(player.name, "enemy").map(id => game.getUnitData(id))
            .filter((unit): unit is UnitData => isObservedLivingUnit(unit));
        const anchors = game.getVisibleUnits(player.name, "self", rules => rules.constructionYard || rules.refinery || rules.weaponsFactory)
            .map(id => game.getUnitData(id)).filter((unit): unit is UnitData => !!unit);
        const homeThreats = enemies.filter(enemy => enemy.rules.isSelectableCombatant && !enemy.rules.harvester &&
            anchors.some(base => location(base).distanceTo(location(enemy)) <= sp(game, player.name, 'pressure.armyHomeThreatRadius')));
        const minerRaider = context.difficulty === "brutal" ? findHarvesterRaidThreat(game, player.name, enemies) : undefined;
        if (minerRaider && !homeThreats.some(t => t.id === minerRaider.id)) {
            homeThreats.push(minerRaider);
        }
        const approachThreats = enemies.filter(enemy => enemy.rules.isSelectableCombatant && !enemy.rules.harvester &&
            anchors.some(base => {
                const d = location(base).distanceTo(location(enemy));
                return d > sp(game, player.name, 'pressure.armyHomeThreatRadius') && d <= sp(game, player.name, 'pressure.armyApproachRadius');
            }));
        const incomingStrikeForce = approachThreats.length >= sp(game, player.name, 'pressure.incomingStrikeForceCount') || approachThreats.some(e => (e.type as any) === ObjectType.Vehicle);
        const rally = matchAwareness.getMainRallyPoint();
        this.squad ??= new CombatSquad(rally, rally, sp(game, player.name, 'assault.fieldTargetRadius'));
        this.squad.setAirSafety(getOpeningAirBudget(game, playerData) === 2);
        const mapSize = game.mapApi.getRealMapSize?.();
        const maxDim = mapSize ? Math.max(mapSize.width, mapSize.height) : 60;
        const largeMap = maxDim > sp(game, player.name, 'assault.longMapDimension');
        const longStartRadius = sp(game, player.name, 'assault.longStartSeparationRadius');
        const enemyDir = getKnownEnemyDirections(game, playerData)[0];
        const targetDist = enemyDir ? playerData.startLocation.distanceTo(enemyDir) : 0;
        const isLongMap = largeMap && targetDist > longStartRadius;

        const reserveWindowOpen = mobileRoles &&
            this.sovietRecoveryEndTick !== undefined && tick < this.sovietRecoveryEndTick && armor.length < SOVIET_RECOVERY_ARMOR_COUNT;
        // Capturable structures can be tactical targets without identifying the enemy's base.
        const reserveEnemyDir = reserveWindowOpen
            ? getKnownEnemyDirections(game, playerData, rules => rules.constructionYard || rules.refinery || rules.weaponsFactory)[0]
            : undefined;
        const openingDistance = reserveEnemyDir ? playerData.startLocation.distanceTo(reserveEnemyDir) : 0;
        const shortOpening = !!reserveEnemyDir && openingDistance <= sp(game, player.name, 'assault.earlyAssaultRadius');
        const longOpening = largeMap && openingDistance > longStartRadius;
        const holdingSovietReserve = reserveWindowOpen && !shortOpening && !longOpening;

        // Dynamic combat strength evaluation across both armies and defensive structures
        let ourPower = 0;
        for (const unit of fighting) {
            if (["HTNK", "MTNK"].includes(unit.name)) ourPower += sp(game, player.name, 'assault.coreArmorPower');
            else if (["APOC", "SREF", "MGTK"].includes(unit.name)) ourPower += sp(game, player.name, 'assault.heavyArmorPower');
            else if (["HTK", "FV"].includes(unit.name)) ourPower += sp(game, player.name, 'assault.counterArmorPower');
            else if (unit.name === "JUMPJET") ourPower += sp(game, player.name, 'assault.airUnitPower');
            else if (unit.name === "ZEP") ourPower += sp(game, player.name, 'assault.kirovPower');
            else if ((unit.type as any) === ObjectType.Infantry) ourPower += sp(game, player.name, 'assault.infantryPower');
        }
        const adjustedEnemy = context.difficulty === "brutal"
            ? getMemoryAdjustedEnemyCounts(game, player.name, s.enemy.vehicles ?? 0, s.enemy.defences ?? 0, s.enemy.aircraft ?? 0)
            : { vehicles: s.enemy.vehicles ?? 0, defences: s.enemy.defences ?? 0, aircraft: s.enemy.aircraft ?? 0 };
        const enemyArmor = adjustedEnemy.vehicles;
        const enemyDefences = adjustedEnemy.defences;
        const enemyInfantry = (s.enemy.infantry ?? 0);
        const enemyAircraft = adjustedEnemy.aircraft;
        const lightDefences = tick >= sp(game, player.name, 'assault.lateGameTick') && armor.length >= sp(game, player.name, 'assault.lateAdvantageMinArmor') ? enemies.filter(enemy =>
            (enemy.type as any) === ObjectType.Building && (enemy.rules.primary || enemy.rules.secondary) &&
            ["GAPILL", "NALASR"].includes(enemy.name)).length : 0;
        const enemyPower = enemyArmor * sp(game, player.name, 'assault.coreArmorPower') + (enemyDefences - lightDefences) * sp(game, player.name, 'assault.heavyDefensePower') + lightDefences * sp(game, player.name, 'assault.lightDefensePower') + enemyInfantry * sp(game, player.name, 'assault.infantryPower') + enemyAircraft * sp(game, player.name, 'assault.airUnitPower');
        const forceRatio = enemyPower > 0 ? ourPower / enemyPower : sp(game, player.name, 'assault.noEnemyForceRatio');
        const hasHeavyDefences = enemyDefences >= sp(game, player.name, 'assault.heavyDefenceCount');
        const hasSiege = units.some(u => ["SREF", "ZEP", "V3"].includes(u.name));

        const minArmor = isLongMap ? (enemyArmor > sp(game, player.name, 'assault.longMapEnemyArmorCount') ? sp(game, player.name, 'assault.minArmorLongMapVsArmor') : sp(game, player.name, 'assault.minArmorShortMap')) : sp(game, player.name, 'assault.minArmorShortMap');
        const isLateGame = tick >= sp(game, player.name, 'assault.lateGameTick');
        const earlyRookiePressure = context.difficulty === "brutal" &&
            canEarlyRookiePressure(armor, enemies, enemyArmor, enemyDefences, enemyAircraft, incomingStrikeForce, homeThreats.length > 0, game, player.name);
        // Against heavy static defenses (2+ towers), require either siege weapons or decisive armor mass
        const defenseReady = !hasHeavyDefences || hasSiege || (armor.length >= Math.max(sp(game, player.name, 'assault.defenceArmorFloor'), enemyArmor + enemyDefences * sp(game, player.name, 'assault.defenseArmorFactor')) && forceRatio >= sp(game, player.name, 'assault.defenceForceRatio'));
        const lateArmorAdvantage = defenseReady && isLateGame && armor.length >= sp(game, player.name, 'assault.lateAdvantageMinArmor') && armor.length > enemyArmor &&
            enemyAircraft === 0 && enemyDefences === lightDefences && forceRatio >= sp(game, player.name, 'assault.lateAdvantageForceRatio') &&
            armor.every(unit => unit.hitPoints >= unit.maxHitPoints * sp(game, player.name, 'assault.lateAdvantageMinHpFraction'));
        const holdTrickle = context.difficulty === "brutal" &&
            !earlyRookiePressure &&
            shouldHoldTrickleAssault(tick, s.harvesters, armor, enemies, enemyInfantry, air.length, hasSiege, game, player.name, !this.attacking);
        // Razor brawl ledger (`火力账不过不动手`): pure grizzly lines never march into a known
        // rhino wall unless live unit-rules math says the line wins — the 1:4 parity feeds stop here.
        const razorBrawlHold = context.difficulty === "brutal" &&
            !earlyRookiePressure && !hasSiege && air.length < 2 &&
            shouldHoldGrizzlyRazorBrawl(armor, enemies, game, player.name);
        const canAssault = !holdTrickle && !razorBrawlHold && (earlyRookiePressure || (defenseReady && (
            lateArmorAdvantage || (enemyArmor === 0
                ? armor.length >= minArmor && forceRatio >= sp(game, player.name, 'assault.emptyFieldForceRatio')
                : armor.length >= sp(game, player.name, 'assault.assaultMinArmor') && (armor.length >= enemyArmor + sp(game, player.name, 'assault.assaultArmorLead') || armor.length >= sp(game, player.name, 'assault.assaultArmorCap')) && forceRatio >= sp(game, player.name, 'assault.assaultForceRatio')
            ) ||
            (factories > 0 && (
                (!isLongMap && armor.length >= sp(game, player.name, 'assault.minArmorShortMap') && enemyArmor <= sp(game, player.name, 'assault.opportunisticEnemyArmorCap') && enemyDefences === 0 && targetDist <= sp(game, player.name, 'assault.earlyAssaultRadius')) ||
                (isLateGame && armor.length >= sp(game, player.name, 'assault.opportunisticArmorCount') && armor.length > enemyArmor && enemyArmor <= sp(game, player.name, 'assault.opportunisticEnemyArmorCap')) ||
                (!isLongMap && armor.length >= sp(game, player.name, 'assault.opportunisticArmorCount') && enemyArmor === 0 && targetDist <= sp(game, player.name, 'assault.earlyAssaultRadius'))
            ))
        )));
        const infantryPush = openingInfantry && infantry.length >= this.plan!.minimumUnits && enemyArmor <= sp(game, player.name, 'assault.infantryPushEnemyArmorCap') && enemyAircraft === 0 && enemyDefences < sp(game, player.name, 'assault.infantryPushEnemyDefenseCount');
        const kirovCount = units.filter(unit => unit.name === "ZEP").length;
        const lateCleanup = context.difficulty === "brutal" &&
            canCleanupCrippledEnemy(tick, armor.length, enemyArmor, enemyDefences, enemyAircraft, enemies);
        const airAssault = air.length >= sp(game, player.name, 'assault.airAssaultCount') || kirovCount >= 1;
        const center = fighting.length === units.length ? this.getCenterOfMass() ?? rally : fighting.length
            ? fighting.reduce((sum, unit) => sum.add(location(unit)), new Vector2()).multiplyScalar(1 / fighting.length) : rally;
        const nearestHomeThreat = homeThreats.length
            ? [...homeThreats].sort((a, b) => location(a).distanceTo(center) - location(b).distanceTo(center) || a.id - b.id)[0]
            : undefined;

        const isArmorFormed = armor.length >= sp(game, player.name, 'assault.formedArmor');
        const isDirectBaseAssault = !!nearestHomeThreat && (
            (nearestHomeThreat.type as any) === ObjectType.Vehicle ||
            nearestHomeThreat.rules.crushable === false ||
            (context.difficulty === "brutal" && isSwarmDirectBaseAssault(homeThreats.length, armor.length)) ||
            anchors.some(base => location(base).distanceTo(location(nearestHomeThreat!)) <= sp(game, player.name, 'defense.directBaseAssaultRadius'))
        );
        const shouldDefendHomeThreat = !!nearestHomeThreat && (isArmorFormed || isDirectBaseAssault);
        const canIntercept = incomingStrikeForce && center.distanceTo(rally) < sp(game, player.name, 'defense.interceptRallyRadius');
        const canLaunchOuterInterception = !holdingSovietReserve && isArmorFormed && canIntercept &&
            !(holdTrickle && !mobileRoles && shouldHoldGrizzlyAssaultAgainstRhinos(armor, approachThreats, air.length, hasSiege));

        const campaign = context.difficulty === "brutal" ? context.campaign : undefined;
        const canPress = campaign?.intent === "press" && !shouldDefendHomeThreat && !canIntercept &&
            !holdingSovietReserve && !infantryPush && !airAssault && !lateCleanup &&
            forceRatio >= sp(game, player.name, 'assault.emptyFieldForceRatio');
        const wasAttacking = this.attacking;
        const pressureInterrupted = this.updatePressure(context, armor, enemies, canPress);
        if (pressureInterrupted) this.nextTargetCheck = tick;
        const canUpdateTarget = tick >= this.nextTargetCheck;
        const nearestApproach = canUpdateTarget && canIntercept
            ? [...approachThreats].sort((a, b) => location(a).distanceTo(center) - location(b).distanceTo(center) || a.id - b.id)[0]
            : undefined;
        // Keep the armored army on the main front while smaller missions can raid distant derricks.
        const avoidRemoteOil = mobileRoles && armor.length > 0 && !lateCleanup;
        const chooseObjective = () => {
            const retargetFarRadius = sp(game, player.name, 'assault.retargetFarRadius');
            const isMainObjective = (unit: { rules: TechnoRules; tile: { rx: number; ry: number } }) =>
                !isCashOutpost(unit.rules) || center.distanceTo(location(unit)) <= retargetFarRadius;
            const avoidStall = canPress && this.previousPressure?.stalled && tick < this.previousPressure.retryAt
                ? this.previousPressure.id : undefined;
            const objectives = avoidRemoteOil || avoidStall !== undefined ? enemies.filter(enemy =>
                (!avoidRemoteOil || isMainObjective(enemy)) && enemy.id !== avoidStall) : enemies;
            const previous = objectives.find(enemy => enemy.id === this.targetId);
            const prevDist = previous ? center.distanceTo(location(previous)) : Infinity;
            const prevIsArmedDefense = previous && isArmedEnemyStructure(previous);
            const nearbyArmedDefense = enemies.find(enemy =>
                isArmedEnemyStructure(enemy) &&
                center.distanceTo(location(enemy)) <= sp(game, player.name, 'assault.nearbyDefenseRadius')
            );
            const shouldRetarget = !previous ||
                (!prevIsArmedDefense && !!nearbyArmedDefense) ||
                (prevDist > retargetFarRadius && objectives.some(e => center.distanceTo(location(e)) <= sp(game, player.name, 'assault.retargetNearRadius'))) ||
                ((previous.rules.type === ObjectType.Vehicle || (previous.type as any) === ObjectType.Vehicle) && !previous.rules.harvester && prevDist > sp(game, player.name, 'assault.chasingVehicleRadius') &&
                    enemies.some(e => (e.type as any) === ObjectType.Building && center.distanceTo(location(e)) <= sp(game, player.name, 'assault.nearbyDefenseRadius')));

            return (!shouldRetarget && previous)
                ? { targetId: previous.id, location: location(previous), rules: previous.rules,
                    isStructure: (previous.type as any) === ObjectType.Building || Boolean(previous.rules.constructionYard || previous.rules.refinery || previous.rules.weaponsFactory) }
                : chooseBrutalStrategicObjective(game, player.name, center, objectives, hasSiege, forceRatio,
                    avoidRemoteOil || avoidStall !== undefined
                        ? building => (!avoidRemoteOil || isMainObjective(building)) && building.id !== avoidStall : undefined);
        };
        const protectedIntent = campaign?.intent === "defend" || campaign?.intent === "recover";
        const massInfantry = infantry.length >= sp(game, player.name, 'assault.infantryAssaultCount');
        const assessGroundLaunch = !!campaign && !this.attacking && !shouldDefendHomeThreat && !air.length &&
            !hasSiege && !openingInfantry && !massInfantry && !lateCleanup;
        let consideredObjective: ReturnType<typeof chooseObjective> | null = null;
        let localSupportReady = true;
        let supportedCounter = false;
        if (!assessGroundLaunch) this.heldGroundContact = undefined;
        if (assessGroundLaunch && canUpdateTarget && (canAssault || canLaunchOuterInterception)) {
            if (!nearestApproach && canAssault && !holdingSovietReserve) consideredObjective = chooseObjective();
            const contactId = nearestApproach?.id ?? consideredObjective?.targetId;
            const contact = nearestApproach ? location(nearestApproach) : consideredObjective?.location;
            const engagement = contact && estimateLocalEngagement(game, player.name, fighting, armor, enemies, contact,
                sp(game, player.name, 'assault.marchArrive'), sp(game, player.name, 'assault.fieldTargetRadius'));
            if (engagement) {
                // A selected counterattack uses the lower retreat bound to avoid reversing course at parity.
                const continuingIntercept = nearestApproach && nearestApproach.id === this.interceptionTargetId;
                const healthyCore = engagement.coreHpRatio >= sp(game, player.name, 'assault.lateAdvantageMinHpFraction');
                const minFireRatio = !protectedIntent || continuingIntercept ? sp(game, player.name, 'assault.retreatForceRatio') :
                    healthyCore ? sp(game, player.name, 'assault.emptyFieldForceRatio') : sp(game, player.name, 'assault.assaultForceRatio');
                localSupportReady = engagement.fireRatio >= minFireRatio;
                supportedCounter = localSupportReady && contact !== undefined && campaign?.homeThreat !== undefined &&
                    contact.distanceTo(campaign.homeThreat.position) <= sp(game, player.name, 'assault.fieldTargetRadius');
                this.heldGroundContact = !localSupportReady && contactId !== undefined
                    ? { id: contactId, until: tick + 2 * TARGET_UPDATE_INTERVAL } : undefined;
            } else {
                // Pulling back can put the same contact outside our short forecast.
                // Briefly finish regrouping, then return to the ordinary unknown policy.
                const hold = this.heldGroundContact;
                localSupportReady = !hold || hold.id !== contactId || tick >= hold.until;
                if (localSupportReady) this.heldGroundContact = undefined;
            }
        }
        const protectingObservedAsset = protectedIntent && (campaign?.homeThreat?.ground ?? 0) > 0;
        const commitGroundLaunch = !assessGroundLaunch || (canUpdateTarget && localSupportReady &&
            (!protectingObservedAsset || nearestApproach !== undefined || supportedCounter));
        const fieldAssault = holdingSovietReserve
            ? airAssault && air.length === units.length
            : (canAssault && commitGroundLaunch) || airAssault || massInfantry;
        if (fieldAssault || lateCleanup || infantryPush) {
            this.attacking = true;
        }
        const outnumbered = enemyArmor > 0 && armor.length < Math.min(enemyArmor, sp(game, player.name, 'assault.retreatArmorCap'));
        const powerDeficit = enemyPower > sp(game, player.name, 'assault.retreatPowerFloor') && forceRatio < sp(game, player.name, 'assault.retreatForceRatio');
        const decimated = !lateCleanup && armor.length < (isLateGame ? sp(game, player.name, 'assault.decimatedLate') : (hasHeavyDefences ? sp(game, player.name, 'assault.decimatedVsHeavyDefence') : sp(game, player.name, 'assault.decimatedEarly')));
        if (!infantryPush && !earlyRookiePressure && !lateCleanup && (decimated || outnumbered || powerDeficit || (units.length < sp(game, player.name, 'assault.exhaustedArmyCount') && !air.length))) {
            const keepAirAssault = context.difficulty === "brutal"
                ? shouldKeepBrutalAirAssaultWhenDecimated(air.length, kirovCount, enemyArmor)
                : (air.length > 0 || kirovCount > 0);
            if (!keepAirAssault) {
                this.attacking = false;
            }
        }
        const frontPlan = context.difficulty === "brutal" && !protectedIntent
            ? evaluateMainFrontStandoffAndHysteresis(game, player.name, this.attacking, shouldDefendHomeThreat, incomingStrikeForce, holdingSovietReserve, armor, infantry, enemies, center, rally, forceRatio, enemyDir)
            : undefined;
        if (frontPlan) this.attacking = frontPlan.attacking;
        // Razor brawl ledger is a hard veto, not a soft launch gate: a losing grizzly brawl gets
        // unlatched every frame until the line actually wins (book-keeping, hysteresis and stale
        // march targets cannot keep the feed alive). Home defense fights are untouched.
        if (razorBrawlHold && !shouldDefendHomeThreat) this.attacking = false;
        if (!this.attacking) this.pressure = undefined;
        if (canUpdateTarget) {
            this.nextTargetCheck = tick + TARGET_UPDATE_INTERVAL;
            this.interceptionTargetId = undefined;
            let onUnexploredStartMarch = false;
            if (!this.attacking) {
                if (shouldDefendHomeThreat && nearestHomeThreat) {
                    this.attackArea = location(nearestHomeThreat);
                    this.targetId = undefined;
                    this.interceptionTargetId = nearestHomeThreat.id;
                } else if (canLaunchOuterInterception && localSupportReady && nearestApproach) {
                    this.attackArea = location(nearestApproach);
                    this.targetId = undefined;
                    this.interceptionTargetId = nearestApproach.id;
                } else if (frontPlan?.standoffTarget) {
                    this.attackArea = frontPlan.standoffTarget;
                    this.targetId = undefined;
                } else {
                    const forward = rally.clone().sub(playerData.startLocation);
                    if (forward.length() > 4) forward.multiplyScalar(4 / forward.length());
                    const threat = assessGroundLaunch && protectedIntent ? campaign?.homeThreat : undefined;
                    const asset = threat && anchors.find(base => location(base).equals(threat.asset));
                    const protectedRally = asset && threat ? getProtectedRally(game, player.name, asset, threat.position,
                        playerData.startLocation, sp(game, player.name, 'defense.reserveArmyRadius'), anchors) : undefined;
                    this.attackArea = protectedRally ?? playerData.startLocation.clone().add(forward);
                    this.targetId = undefined;
                }
            } else if ((homeThreats.length && (center.distanceTo(rally) < sp(game, player.name, 'defense.attackingHomeResponseRadius') || homeThreats.length >= sp(game, player.name, 'defense.attackingHomeResponseCount') || isDirectBaseAssault ||
                homeThreats.some(enemy => enemy.rules.primary && ((enemy.type as any) === ObjectType.Vehicle ||
                    anchors.some(base => location(base).distanceTo(location(enemy)) <= sp(game, player.name, 'defense.armedBaseIntruderRadius')))))) && nearestHomeThreat) {
                // Respond immediately to defend base against intruders
                this.attackArea = location(nearestHomeThreat);
                this.targetId = undefined;
                this.interceptionTargetId = nearestHomeThreat.id;
            } else if (nearestApproach) {
                this.attackArea = location(nearestApproach);
                this.targetId = nearestApproach.id;
                this.interceptionTargetId = nearestApproach.id;
            } else {
                const chosen = consideredObjective === null ? chooseObjective() : consideredObjective;
                const activeTarget = wasAttacking ? enemies.find(enemy => enemy.id === this.targetId) : undefined;
                if (!this.pressure && canPress && !pressureInterrupted) {
                    this.startPressure(context, armor, enemies, center, activeTarget, chosen?.targetId);
                }

                if (this.pressure) {
                    this.targetId = this.pressure.target.id;
                    this.attackArea = this.pressure.firingPoint;
                    this.lastEnemyLocation = location(this.pressure.target);
                } else if (chosen) {
                    this.targetId = chosen.targetId;
                    this.attackArea = chosen.location;
                    if (!chosen.isStructure) {
                        this.lastEnemyLocation ??= chosen.location;
                    } else if (!mobileRoles || !isCashOutpost(chosen.rules)) {
                        this.lastEnemyLocation = chosen.location;
                    }
                } else if (this.lastEnemyLocation && center.distanceTo(this.lastEnemyLocation) > sp(game, player.name, 'assault.lastEnemyArrivalRadius')) {
                    this.attackArea = this.lastEnemyLocation;
                } else {
                    this.lastEnemyLocation = undefined;
                    onUnexploredStartMarch = true;
                    const fallbackDir = rally;
                    const searchDirection = getKnownEnemyDirections(game, playerData,
                        avoidRemoteOil ? rules => !isCashOutpost(rules) : undefined)[0] ?? fallbackDir;
                    const startTile = game.mapApi.getTile(searchDirection.x, searchDirection.y);
                    const dirKey = `${searchDirection.x},${searchDirection.y}`;
                    const distToDir = center.distanceTo(searchDirection);
                    if (dirKey !== this.stuckDirKey) {
                        this.stuckDirKey = dirKey;
                        this.stuckDirBestDist = distToDir;
                        this.stuckDirSince = tick;
                    } else if (distToDir < this.stuckDirBestDist - 2) {
                        this.stuckDirBestDist = distToDir;
                        this.stuckDirSince = tick;
                    }
                    const dirStuck = context.difficulty === "brutal" && isLateGame && tick - this.stuckDirSince > sp(game, player.name, 'assault.approachProgressTimeoutTicks');
                    const searchTile = this.searchArea ? game.mapApi.getTile(this.searchArea.x, this.searchArea.y) : undefined;
                    const keepingBypassSearch = context.difficulty === "brutal" && !!searchTile && !game.mapApi.isVisibleTile(searchTile, player.name);
                    this.attackArea = (startTile && game.mapApi.isVisibleTile(startTile, player.name)) || dirStuck || keepingBypassSearch
                        ? this.searchUnexplored(game, player.name, center, searchDirection) : searchDirection;
                }
            }
            if (!onUnexploredStartMarch) {
                this.stuckDirKey = "";
                this.stuckDirBestDist = Infinity;
                this.stuckDirSince = tick;
            }
        }
        const isIntercepting = !this.attacking && canLaunchOuterInterception && (!assessGroundLaunch ||
            approachThreats.some(threat => threat.id === this.interceptionTargetId));
        this.squad.setDefensiveRadius(this.attacking ? undefined : (shouldDefendHomeThreat || isIntercepting ? sp(game, player.name, 'defense.activeArmyRadius') : (frontPlan?.leashRadius ?? sp(game, player.name, 'defense.reserveArmyRadius'))));
        this.squad.setAttackArea(this.attackArea);
        const giInterceptionTarget = context.difficulty === "brutal" && !mobileRoles && !isLateGame && !hasSiege &&
            armor.length > 2 && armor.length <= sp(game, player.name, 'assault.assaultMinArmor') &&
            armor.every(unit => unit.name === "MTNK") && infantry.filter(unit => unit.name === "E1").length >= 2 &&
            !homeThreats.some(enemy => anchors.some(base =>
                location(base).distanceTo(location(enemy)) <= sp(game, player.name, 'defense.directBaseAssaultRadius')))
            ? enemies.find(enemy => enemy.id === this.interceptionTargetId && enemy.name === "HTNK") : undefined;
        // The standard strategy registers the repair mission before the field army.
        const medicTarget = campaign && fighting.length < units.length
            ? this.controller.getMissions().find((mission): mission is VehicleRepairMission => mission instanceof VehicleRepairMission)
                ?.getPendingParasiteRepairTarget(context) : undefined;
        const captureDefense = context.difficulty === "brutal" && infantry.some(unit => unit.name === "E1")
            ? { threats: getCriticalFactoryCaptureThreats(enemies, anchors), deployedGiOnly: true }
            : undefined;
        this.squad.onAiUpdate(context, this, this.logger,
            giInterceptionTarget ? { target: giInterceptionTarget, enemies } : undefined, captureDefense, this.pressure, medicTarget);

        const available = new Set(player.production.getAvailableObjects().map(option => option.name));
        const requests: Record<string, number> = {};
        const want = (name: string, count: number, priority: number) => {
            if (available.has(name) && (s.own[name] ?? 0) < count) requests[name] = priority;
        };
        const allied = available.has("MTNK");
        const conscripts = getBasicInfantryBudget("E2", context.difficulty);
        if (openingInfantry) want(this.plan!.composition.E2 ? "E2" : "E1", this.plan!.maximumUnits, sp(game, player.name, 'production.infantryOpeningPriority'));
        if (s.harvesters && !allied && !mobileRoles) want("E2", conscripts.total, 20);
        const tank = allied ? "MTNK" : "HTNK", aa = allied ? "FV" : "HTK";
        const heavyTank = allied ? (available.has("SREF") ? "SREF" : (available.has("MGTK") ? "MGTK" : "MTNK")) : null;
        const core = countCoreTanks(s);
        const airPlan = this.plan?.composition.JUMPJET || this.plan?.composition.ZEP;
        if (heavyTank && available.has(heavyTank) && heavyTank !== tank) want(heavyTank, sp(game, player.name, 'production.heavyTankCap'), sp(game, player.name, 'production.heavyTankPriority'));
        const tankCap = (airPlan && !(context.difficulty === "brutal" && shouldLiftAirPlanTankCap(tick, s.credits)))
            ? sp(game, player.name, 'production.airPlanTankCap')
            : sp(game, player.name, 'production.fieldTankCap');
        want(tank, tankCap, core < sp(game, player.name, 'production.initialCoreTankCount') ? sp(game, player.name, 'production.fieldInitialTankPriority') : core < sp(game, player.name, 'production.mediumCoreTankCount') ? sp(game, player.name, 'production.fieldMediumTankPriority') : sp(game, player.name, 'production.fieldLargeTankPriority'));
        const airThreat = matchAwareness.getThreatCache()?.totalOffensiveAirThreat ?? 0;
        const enemyInf = s.enemy.infantry ?? 0;
        const aaTarget = airThreat > 0 ? Math.max(2, Math.ceil(core / sp(game, player.name, 'production.corePerAirCounterFactor'))) : enemyInf >= sp(game, player.name, 'production.fieldInfantryResponseCount') ? Math.min(sp(game, player.name, 'production.fieldInfantryCounterCap'), Math.max(1, Math.ceil(enemyInf / sp(game, player.name, 'production.infantryPerArmorFactor')))) : Math.max(1, Math.ceil(core / sp(game, player.name, 'production.corePerIdleCounterFactor')));
        if (core >= sp(game, player.name, 'production.fieldCounterCoreCount') || airThreat > 0 || enemyInf >= sp(game, player.name, 'production.fieldInfantryResponseCount')) want(aa, aaTarget, enemyInf >= sp(game, player.name, 'production.fieldUrgentInfantryCount') ? sp(game, player.name, 'production.fieldUrgentCounterPriority') : sp(game, player.name, 'production.fieldCounterPriority'));
        for (const name of Object.keys(this.plan?.composition ?? {})) {
            if (name === tank || name === aa || name === "E1" || name === "E2" || name === "DESO") continue;
            if (context.difficulty === "brutal" && !shouldAllowBrutalSupportRequest(name, factories, core, s.harvesters, s.credits, game, player.name)) continue;
            const openingAir = name === "JUMPJET" ? getOpeningAirBudget(game, playerData) : 0;
            const cap = name === "JUMPJET" ? s.harvesters < 2 ? openingAir : s.harvesters < sp(game, player.name, 'production.largeAirMinHarvesters') ? Math.max(openingAir, sp(game, player.name, 'production.mediumAirCap')) : sp(game, player.name, 'production.largeAirCap')
                : name === "ZEP" ? sp(game, player.name, 'production.kirovCap') : name === "V3" || name === "SREF" ? sp(game, player.name, 'production.artilleryCap') : sp(game, player.name, 'production.otherSupportCap');
            const supportPrio = name === "ZEP" && !(s.own.ZEP > 0) && s.harvesters >= 2
                ? (context.difficulty === "brutal" ? getBrutalFirstKirovPriority() : sp(game, player.name, 'production.firstKirovPriority'))
                : sp(game, player.name, 'production.supportUnitPriority');
            want(name, cap, supportPrio);
        }
        // Take command of free paradrops and returning units. The queue controller
        // caps ordinary infantry; this low request cannot borrow the locked reserve.
        const assigned = new Set(this.controller.getMissions().flatMap(mission => mission.getUnitIds()));
        const giReserveFloor = context.difficulty === "brutal"
            ? getBrutalEffectiveGiFloor(armor.length, sp(game, player.name, 'defense.freeGiReserveCount'))
            : sp(game, player.name, 'defense.freeGiReserveCount');
        const free = game.getVisibleUnits(player.name, "self", rules => rules.isSelectableCombatant && !rules.harvester &&
            !["DESO", "DOG", "ADOG", "TERROR", "DRON", "BEAG", "ORCA"].includes(rules.name) &&
            (rules.name !== "E1" || (s.own.E1 ?? 0) > giReserveFloor) &&
            (rules.name !== "E2" || (!mobileRoles && (s.own.E2 ?? 0) > conscripts.reserve)))
            .filter(id => !assigned.has(id));
        if (free.length) return requestSpecificUnits(free, sp(game, player.name, 'assault.freeUnitPriority'));
        return requestUnits(requests);
    }

    private startPressure(context: MissionContext, armor: UnitData[], enemies: UnitData[], center: Vector2,
        activeTarget: UnitData | undefined, preferredId: number | undefined) {
        if (!armor.length || (activeTarget && !isPressureStructure(activeTarget))) return;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        if (tick < this.nextPressureRouteCheck) return;
        const failedId = this.previousPressure && tick < this.previousPressure.retryAt ? this.previousPressure.id : undefined;
        const candidates = (activeTarget ? [activeTarget] : enemies.filter(isPressureStructure))
            .filter(target => target.id !== failedId)
            .sort((a, b) => Number(b.id === preferredId) - Number(a.id === preferredId) ||
                location(a).distanceToSquared(center) - location(b).distanceToSquared(center) || a.id - b.id)
            .slice(0, 2);
        if (candidates.length) this.nextPressureRouteCheck = tick + sp(game, player.name, 'assault.noTargetRetargetTicks');
        for (const target of candidates) {
            const approach = findPressureApproach(game, player.name, armor, enemies, target);
            if (!approach) continue;
            const remaining = this.getPressureDistance(armor, approach);
            this.pressure = { ...approach, launched: tick, progressAt: tick, remaining };
            this.logger(`Field army advancing on ${target.name} ${target.id} via ${approach.firingPoint.x},${approach.firingPoint.y}`);
            return;
        }
    }

    private updatePressure(context: MissionContext, armor: UnitData[], enemies: UnitData[], allowed: boolean): boolean {
        const operation = this.pressure;
        if (!operation) return false;
        const { game, player } = context;
        const tick = game.getCurrentTick();
        const target = enemies.find(enemy => enemy.id === operation.target.id);
        const core = armor.filter(unit => operation.coreIds.has(unit.id));
        if (!allowed || !target || !isPressureStructure(target) || !this.attacking ||
            core.length < operation.coreIds.size || core.some(unit =>
                !isPressureCoreReady(game, player.name, unit, target) || hasPressureArmorContact(game, unit, enemies))) {
            this.pressure = undefined;
            return true;
        }

        if (target.healthLevel !== undefined && operation.target.healthLevel !== undefined &&
            target.healthLevel > operation.target.healthLevel) operation.progressAt = tick;
        if (tick >= this.nextTargetCheck) {
            const remaining = this.getPressureDistance(core, operation);
            if (remaining < operation.remaining - 1) {
                operation.progressAt = tick;
                operation.remaining = remaining;
            }
            const stagnationLimit = sp(game, player.name, 'assault.searchProgressTimeoutTicks');
            const stalled = tick - operation.progressAt >= stagnationLimit;
            if (stalled || tick - operation.launched >= sp(game, player.name, 'assault.approachProgressTimeoutTicks')) {
                this.previousPressure = { id: target.id, retryAt: tick + stagnationLimit, stalled };
                if (stalled) {
                    this.targetId = undefined;
                    this.lastEnemyLocation = undefined;
                }
                this.pressure = undefined;
                return true;
            }
        }
        operation.target = target;
        return false;
    }

    private getPressureDistance(core: UnitData[], operation: PressureApproach): number {
        return Math.max(...core.filter(unit => operation.coreIds.has(unit.id))
            .map(unit => location(unit).distanceTo(operation.firingPoint)));
    }

    private searchUnexplored(game: GameApi, player: string, center: Vector2, fallback: Vector2): Vector2 {
        const tick = game.getCurrentTick();
        if (this.searchArea) {
            const tile = game.mapApi.getTile(this.searchArea.x, this.searchArea.y);
            const distance = center.distanceTo(this.searchArea);
            if (distance < this.searchDistance - 1) {
                this.searchDistance = distance;
                this.searchProgressAt = tick;
            }
            const visible = tile && game.mapApi.isVisibleTile(tile, player);
            if (!visible && tick < this.searchProgressAt + sp(game, player, 'assault.searchProgressTimeoutTicks')) return this.searchArea;
            if (!visible) this.failedSearches.set(`${this.searchArea.x},${this.searchArea.y}`, tick);
        }
        const size = game.mapApi.getRealMapSize();
        const options: { point: Vector2; distance: number }[] = [];
        for (let x = 4; x < size.width; x += 8) for (let y = 4; y < size.height; y += 8) {
            if (tick < (this.failedSearches.get(`${x},${y}`) ?? -Infinity) + sp(game, player, 'assault.failedSearchCooldownTicks')) continue;
            const tile = game.mapApi.getTile(x, y);
            // Selecting a public coordinate to explore is legal. No hidden unit,
            // resource or terrain property is read to choose this destination.
            if (!tile || game.mapApi.isVisibleTile(tile, player)) continue;
            if (game.mapApi.isPassableTile && !game.mapApi.isPassableTile(tile, SpeedType.Track, false, false)) continue;
            const point = new Vector2(x, y);
            options.push({ point, distance: center.distanceTo(point) + fallback.distanceTo(point) * sp(game, player, 'assault.searchFallbackDistanceFactor') });
        }
        options.sort((a, b) => a.distance - b.distance || a.point.x - b.point.x || a.point.y - b.point.y);
        this.searchArea = options.find(opt => isPassableGroundSearchTile(game, game.mapApi.getTile(opt.point.x, opt.point.y), center))?.point;
        this.searchDistance = Infinity;
        this.searchProgressAt = tick;
        if (this.searchArea) return this.searchArea;

        // When all map shroud has been scouted or candidates are exhausted, patrol between candidate enemy starting sectors if enemies exist
        const hasHostiles = game.getPlayers().some(name => name !== player &&
            !game.areAlliedPlayers(player, name) && game.getPlayerData(name).isCombatant);
        if (hasHostiles) {
            const myStart = game.getPlayerData(player).startLocation;
            const otherStarts = game.mapApi.getStartingLocations()
                .filter(point => !point.equals(myStart))
                .sort((a, b) => a.x - b.x || a.y - b.y);
            if (otherStarts.length > 0) {
                const patrolIndex = Math.floor(tick / sp(game, player, 'assault.startPatrolPeriodTicks')) % otherStarts.length;
                return otherStarts[patrolIndex];
            }
        }
        return fallback;
    }
}
