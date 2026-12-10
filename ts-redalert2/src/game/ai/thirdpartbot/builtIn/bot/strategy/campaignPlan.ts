import { Coords } from "@/game/Coords";
import { BuildStatus } from "@/game/gameobject/Building";
import { GameApi, ObjectType, PlayerData, QueueStatus, QueueType, UnitData, Vector2, ZoneType } from "../../game-api";
import { getVisibleResourcePatches } from "../logic/building/baseStretchPlacement";
import { getBrutalMidLateRadarPriority, getBrutalThirdRefineryBoost, getHighScalingMinerPriority,
    getLateWarFloatingFactoryPriority, shouldReadyUrgentSecondFactory } from "../logic/building/brutalEconomyBoost";
import { ResourceTransitionPlanner, type ResourceTransitionPlan } from "../logic/building/resourceTransition";
import { CAMPAIGN_QUEUES, CASH_FORECAST_TICKS, campaignBuildTicks, canFundCampaignDevelopment,
    remainingQueueCost, type OwnQueueSnapshot } from "../logic/building/campaignProductionBudget";
import type { SupabotContext } from "../logic/common/context";
import { estimatedCombatWeapons, isObservedLivingUnit } from "../logic/common/observedUnit";
import { isSovietCountry } from "./basicInfantryBudget";
import { sp } from "./params";

export type CampaignDevelopment = "refinery" | "miner" | "factory" | "tech";

export interface CampaignHomeThreat {
    readonly asset: Vector2;
    readonly position: Vector2;
    /** Earliest plausible contact in simulation ticks, estimated from apparent movement and weapons. */
    readonly eta: number;
    readonly ground: number;
    readonly air: number;
}

export interface BrutalCampaignPlan {
    readonly intent: "opening" | "recover" | "defend" | "develop" | "press";
    readonly homeThreat?: CampaignHomeThreat;
    readonly reserveCredits: number;
    /** Lower estimate from observed deliveries and recurring oil, excluding sales and refunds. */
    readonly incomePerTick: number;
    readonly development?: CampaignDevelopment;
    readonly developmentForecastTicks?: number;
    readonly resourceTransition?: ResourceTransitionPlan;
}

const ASSESS_INTERVAL = 24;
const SECURE_INTERVAL = 180;
const INCOME_WINDOW = 900;
const INVESTMENT_WINDOW = 360;
const CORE_ARMOR = new Set(["MTNK", "HTNK", "MGTK", "APOC", "SREF", "TNKD", "TTNK"]);
const PRODUCTION_COUNTERS = new Set(["FV", "HTK"]);
const BATTLE_LABS = new Set(["GATECH", "NATECH"]);

const pointOf = (unit: UnitData) => new Vector2(unit.tile.rx, unit.tile.ry);
const isReady = (unit: UnitData) => Number(unit.buildStatus) === BuildStatus.Ready && unit.isPoweredOn !== false;
const isCore = (unit: UnitData) => CORE_ARMOR.has(unit.name);
const developmentQueue = (operation: CampaignDevelopment) => operation === "miner" ? QueueType.Vehicles : QueueType.Structures;

type DevelopmentChoice = { operation: CampaignDevelopment; forecastTicks?: number };
type PendingDevelopment = { operation: CampaignDevelopment; until: number; waitingForSlot: boolean; scaled: boolean };

function queueWaitTicks(game: GameApi, snapshot: OwnQueueSnapshot, producers: number): number | undefined {
    if (producers < 1) return;
    if (snapshot.status === QueueStatus.Idle) return 0;
    const item = snapshot.items[0];
    if (!item || snapshot.items.length !== 1 || item.quantity !== 1) return;
    if (snapshot.status === QueueStatus.Ready) return ASSESS_INTERVAL;
    if (snapshot.status !== QueueStatus.Active || typeof item.creditsEach !== "number" || !Number.isFinite(item.creditsSpent)) return;
    const buildTicks = campaignBuildTicks(game, producers, item.creditsEach, item.rules.buildTimeMultiplier);
    if (buildTicks === undefined) return;
    const unpaid = remainingQueueCost(snapshot);
    return Math.max(1, Math.ceil(buildTicks * unpaid / item.creditsEach));
}

function canSupplyAddedFactory(game: GameApi, vehicle: OwnQueueSnapshot, factories: number, yards: number,
    factory: UnitData["rules"], tank: UnitData["rules"], unreserved: number, incomePerTick: number, reserve: number): boolean {
    const factoryTicks = campaignBuildTicks(game, yards, factory.cost, factory.buildTimeMultiplier);
    const currentTankTicks = campaignBuildTicks(game, factories, tank.cost, tank.buildTimeMultiplier);
    const upgradedTankTicks = campaignBuildTicks(game, factories + 1, tank.cost, tank.buildTimeMultiplier);
    const headTicks = queueWaitTicks(game, vehicle, factories);
    if (factoryTicks === undefined || currentTankTicks === undefined || upgradedTankTicks === undefined ||
        upgradedTankTicks >= currentTankTicks || headTicks === undefined) return false;

    // The active head's outstanding bill was already reserved. Cover later tanks during construction
    // and the first faster cycle, then still leave the next tank reserve intact.
    const newTanks = Math.ceil(Math.max(0, factoryTicks - headTicks) / currentTankTicks) + 1;
    return canFundCampaignDevelopment(unreserved, incomePerTick, factory.cost + newTanks * tank.cost,
        reserve, factoryTicks + upgradedTankTicks);
}

function mineIncomeValues(game: GameApi): readonly [number, number] {
    // The implementation supplies the merged INI, including map overrides.
    const ini = game.getRulesIni?.() as unknown as {
        getSection(name: string): { get(key: string): unknown } | undefined;
    } | undefined;
    const types = ini?.getSection?.("Tiberiums");
    const value = (id: string, fallback: number) => {
        const type = types?.get(id);
        const cost = typeof type === "string" ? Number(ini?.getSection(type)?.get("Value")) : NaN;
        return Number.isFinite(cost) && cost > 0 ? cost : fallback;
    };
    return [value("0", 25), value("1", 50)];
}

function findHomeThreat(game: GameApi, assets: { unit: UnitData; anchor: UnitData }[], enemies: UnitData[],
    priorPositions: ReadonlyMap<number, Vector2>, elapsed: number): CampaignHomeThreat | undefined {
    const attackers = enemies.flatMap(unit => {
        if (["DOG", "ADOG"].includes(unit.name) || unit.rules.type === ObjectType.Building) return [];
        const weapons = estimatedCombatWeapons(unit, game).filter(weapon => weapon?.projectileRules?.isAntiGround &&
            !weapon.rules?.neverUse && (weapon.rules?.damage !== 0 || weapon.warheadRules?.parasite));
        if (!weapons.length) return [];
        const reach = Math.max(0, ...weapons.map(weapon => weapon.maxRange ?? 0));
        return [{ unit, reach, point: pointOf(unit), airborne: unit.zone === ZoneType.Air }];
    });
    let best: { rank: number; assetId: number; threat: CampaignHomeThreat } | undefined;
    for (const { unit: asset, anchor } of assets) {
        const point = pointOf(asset);
        const contacts = attackers.flatMap(({ unit, reach, point: position, airborne }) => {
            const distance = position.distanceTo(point);
            const mobile = Math.max(1, unit.rules.speed ?? 1);
            if (["DRON", "TERROR"].includes(unit.name) && (!asset.rules.harvester || distance > reach + 4)) return [];
            const approach = Math.max(0, distance - reach - 1);
            const nominalEta = Math.ceil(approach * Coords.LEPTONS_PER_TILE / (mobile * 1.5));
            // Static proximity is enough only near actual firing range. In the outer band use
            // observed movement instead of assuming a distant group can or will cross the route.
            const near = distance <= reach + (airborne ? 8 : 5) && nominalEta <= 360;
            const prior = priorPositions.get(unit.id);
            const closure = prior ? prior.distanceTo(point) - distance : 0;
            const estimatedArrival = closure > 0.75 ? Math.ceil(approach * elapsed / closure) : Infinity;
            const approachRange = unit.rules.type === ObjectType.Vehicle ? 32 : 22;
            const approaching = !airborne && distance <= approachRange && estimatedArrival <= 360;
            if (!near && !approaching) return [];
            return [{ id: unit.id, position, airborne, eta: Math.min(nominalEta, estimatedArrival), near }];
        }).sort((a, b) => a.eta - b.eta || a.id - b.id);
        const first = contacts[0];
        if (!first || (contacts.length === 1 && !first.near)) continue;
        const ground = contacts.filter(contact => !contact.airborne).length;
        const air = contacts.length - ground;
        const rank = (asset.rules.constructionYard ? 80 : 0) + Math.min(5, contacts.length) * 40 - first.eta;
        if (!best || rank > best.rank || (rank === best.rank && asset.id < best.assetId)) {
            best = { rank, assetId: asset.id, threat: { asset: pointOf(anchor), position: first.position, eta: first.eta, ground, air } };
        }
    }
    return best?.threat;
}

/** One campaign decision is shared by the main army, mission admission and production. */
export class BrutalCampaignPlanner {
    private lastAssessment = -Infinity;
    private secureAt = -Infinity;
    private observedSince = 0;
    private operated = false;
    private peakArmor = 0;
    private pendingDevelopment?: PendingDevelopment;
    private readonly resources = new ResourceTransitionPlanner();
    private previousAssets = "";
    private readonly deferred = new Map<CampaignDevelopment, number>();
    private incomeValues?: readonly [number, number];
    private previousCargo = new Map<number, number>();
    private enemyPositions = new Map<number, Vector2>();
    private deposits: { tick: number; value: number }[] = [];
    private previous?: BrutalCampaignPlan;

    update({ game, player }: Pick<SupabotContext, "game" | "player">): BrutalCampaignPlan {
        const tick = game.getCurrentTick();
        const pending = this.pendingDevelopment;
        // The production controller can use an Idle slot between strategic assessments.
        if (pending?.waitingForSlot && tick <= pending.until &&
            player.production.getQueueData(developmentQueue(pending.operation)).status === QueueStatus.Idle) {
            pending.waitingForSlot = false;
            pending.until = tick + INVESTMENT_WINDOW;
        }
        if (this.previous && tick < this.lastAssessment + ASSESS_INTERVAL) return this.previous;
        if (!this.previous) this.observedSince = tick;
        const elapsed = tick - this.lastAssessment;
        this.lastAssessment = tick;
        const data = game.getPlayerData(player.name);
        const own = game.getVisibleUnits(player.name, "self")
            .map(id => game.getUnitData(id)).filter(isObservedLivingUnit);
        const units = own.filter(unit => !!unit.tile);
        const refineries = units.filter(unit => unit.rules.refinery && isReady(unit));
        const factories = units.filter(unit => unit.rules.weaponsFactory && isReady(unit));
        const miners = units.filter(unit => unit.rules.harvester);
        const core = units.filter(unit => isCore(unit) && unit.hasActiveParasite !== true);
        const incomePerTick = this.readIncome(game, tick, units, miners, refineries);
        this.operated ||= factories.length > 0 && refineries.length > 0 && miners.length > 0;
        this.peakArmor = Math.max(this.peakArmor, core.length);

        const assets = units.filter(unit => isReady(unit) && (unit.rules.constructionYard || unit.rules.refinery || unit.rules.weaponsFactory))
            .map(unit => ({ unit, anchor: unit }));
        for (const miner of miners) {
            const point = pointOf(miner);
            const nearest = refineries.map(ref => ({ ref, distance: pointOf(ref).distanceToSquared(point) }))
                .filter(({ distance }) => distance <= 14 ** 2)
                .sort((a, b) => a.distance - b.distance || a.ref.id - b.ref.id)[0];
            if (nearest) assets.push({ unit: miner, anchor: nearest.ref });
        }
        const enemies = game.getVisibleUnits(player.name, "enemy", rules => rules.isSelectableCombatant && !rules.harvester)
            .map(id => game.getUnitData(id)).filter(isObservedLivingUnit).filter(unit => !!unit.tile);
        const homeThreat = findHomeThreat(game, assets, enemies, this.enemyPositions, elapsed);
        this.enemyPositions = new Map(enemies.map(enemy => [enemy.id, pointOf(enemy)]));
        const localCore = homeThreat ? core.filter(unit => pointOf(unit).distanceTo(homeThreat.asset) <= 15).length : core.length;
        const localAirCover = homeThreat ? units.filter(unit => PRODUCTION_COUNTERS.has(unit.name) &&
            pointOf(unit).distanceTo(homeThreat.asset) <= 13).length : 0;
        const recovering = this.operated && (!miners.length || !factories.length || !refineries.length ||
            (this.peakArmor >= 4 && localCore < 2 && (homeThreat?.ground ?? 0) >= 2));
        const mustHold = homeThreat && (homeThreat.ground > Math.max(0, localCore - 1) || homeThreat.air > localAirCover);
        if (recovering || mustHold) this.secureAt = tick + SECURE_INTERVAL;
        const intent = recovering ? "recover" : mustHold || tick < this.secureAt ? "defend" :
            !this.operated ? "opening" : "develop";

        const rules = player.production.getAvailableObjects();
        const tankName = isSovietCountry(data.country?.name) ? "HTNK" : "MTNK";
        const tankCost = rules.find(unit => unit.name === tankName)?.cost ?? 0;
        const reserveCredits = intent === "opening" ? 0 : tankCost;
        const hasLab = units.some(unit => BATTLE_LABS.has(unit.name));
        const assetsKey = `${refineries.length}:${factories.length}:${miners.length}:${hasLab}`;
        if (assetsKey !== this.previousAssets) {
            this.deferred.clear();
            this.pendingDevelopment = undefined;
            this.previousAssets = assetsKey;
        }
        if (intent !== "develop") this.pendingDevelopment = undefined;
        const safeCoreCount = sp(game, data.name, 'economy.safeExpansionCoreCount');
        const guardedIncome = intent === "develop" && !homeThreat && !data.power?.isLowPower &&
            ((tick >= 4800 && core.filter(unit => unit.zone === ZoneType.Ground &&
                unit.hitPoints! >= unit.maxHitPoints! * sp(game, data.name, 'assault.lateAdvantageMinHpFraction')).length >= safeCoreCount) ||
            factories.some(factory => core.filter(unit => unit.zone === ZoneType.Ground && unit.name === tankName &&
                unit.hitPoints! >= unit.maxHitPoints! * sp(game, data.name, 'assault.lateAdvantageMinHpFraction') &&
                pointOf(unit).distanceTo(pointOf(factory)) <= sp(game, data.name, 'pressure.armyHomeThreatRadius')).length >= safeCoreCount));
        let resourceTransition = this.resources.update({
            game, player: data, miners, enemies, refineries: units.filter(unit => unit.rules.refinery),
            refineryRule: rules.find(unit => unit.refinery),
        }, intent === "develop" && !homeThreat);
        const transitionSite = !resourceTransition && this.resources.candidateSite();
        const choice = intent === "develop" ? this.chooseDevelopment(game, data, player.production, {
            refineries: refineries.length, factories: factories.length,
            yards: assets.filter(({ unit }) => unit.rules.constructionYard).length,
            miners: miners.length, armor: core.length, incomePerTick, reserveCredits, guardedIncome, rules, enemies, hasLab,
            transitionSite: !!transitionSite, scaleSafely: !homeThreat && !data.power?.isLowPower,
        }) : undefined;
        const development = choice?.operation;

        if (transitionSite && development === "refinery" && choice?.forecastTicks !== undefined &&
            !player.production.getQueueData(QueueType.Structures).items.some(item => item.rules.refinery)) {
            resourceTransition = this.resources.fund(tick, choice.forecastTicks);
        }
        const pressureReady = !development && core.length >= 4 && miners.length >= 2 &&
            (enemies.some(isCore) || core.length >= 6);
        this.previous = { intent: intent === "develop" && pressureReady ? "press" : intent,
            homeThreat, reserveCredits, incomePerTick, development, developmentForecastTicks: choice?.forecastTicks, resourceTransition };
        return this.previous;
    }

    private readIncome(game: GameApi, tick: number, units: UnitData[], miners: UnitData[], refineries: UnitData[]): number {
        this.incomeValues ??= mineIncomeValues(game);
        const [ore, gem] = this.incomeValues;
        const cargo = new Map<number, number>();
        for (const miner of miners) {
            if (!Number.isFinite(miner.harvestedOre) || !Number.isFinite(miner.harvestedGems)) continue;
            const value = miner.harvestedOre! * ore + miner.harvestedGems! * gem;
            const prior = this.previousCargo.get(miner.id);
            if (prior && ((value === 0 && refineries.some(ref => pointOf(ref).distanceTo(pointOf(miner)) <= 8)) ||
                (value > 0 && value < prior && refineries.some(ref => pointOf(ref).distanceTo(pointOf(miner)) <= 14)))) {
                this.deposits.push({ tick, value: prior });
            }
            cargo.set(miner.id, value);
        }
        this.previousCargo = cargo;
        this.deposits = this.deposits.filter(deposit => deposit.tick > tick - INCOME_WINDOW);
        const recurringOil = units.reduce((sum, unit) => sum + (isReady(unit) && unit.rules.produceCashAmount > 0 &&
            unit.rules.produceCashDelay > 0 ? unit.rules.produceCashAmount / unit.rules.produceCashDelay : 0), 0);
        const observation = Math.min(INCOME_WINDOW, tick - this.observedSince);
        const mined = miners.length > 0 && refineries.length > 0 && observation >= INCOME_WINDOW / 2
            ? this.deposits.reduce((sum, deposit) => sum + deposit.value, 0) / observation : 0;
        return recurringOil + mined * 0.75;
    }

    private chooseDevelopment(game: GameApi, data: PlayerData, production: SupabotContext["player"]["production"], limits: {
        refineries: number; factories: number; yards: number; miners: number; armor: number; incomePerTick: number;
        reserveCredits: number; guardedIncome: boolean; rules: UnitData["rules"][]; enemies: UnitData[]; hasLab: boolean;
        transitionSite: boolean; scaleSafely: boolean;
    }): DevelopmentChoice | undefined {
        const { refineries, factories, yards, miners, armor, incomePerTick, reserveCredits, guardedIncome, rules, enemies, hasLab } = limits;
        if (!factories || !refineries || !miners || armor < 2) return undefined;
        const tick = game.getCurrentTick();
        const refinery = rules.find(rule => rule.refinery);
        const miner = rules.find(rule => rule.harvester);
        const factory = rules.find(rule => rule.weaponsFactory);
        const tech = rules.find(rule => BATTLE_LABS.has(rule.name));
        const tank = rules.find(rule => rule.name === (isSovietCountry(data.country?.name) ? "HTNK" : "MTNK"));
        const candidateRules = { refinery, miner, factory, tech };
        const structure = production.getQueueData(QueueType.Structures);
        const vehicle = production.getQueueData(QueueType.Vehicles);
        const queued = structure.items.some(item => item.rules.refinery) ? "refinery"
            : structure.items.some(item => item.rules.weaponsFactory) ? "factory"
            : structure.items.some(item => BATTLE_LABS.has(item.rules.name)) ? "tech"
            : miners >= 2 && vehicle.items.some(item => item.rules.harvester) ? "miner" : undefined;
        if (queued) {
            this.pendingDevelopment = undefined;
            return { operation: queued };
        }

        const forecast = (operation: CampaignDevelopment, rule: UnitData["rules"]) => {
            const allowExtendedStructureForecast = tick >= 5600 && incomePerTick > 0 && (operation === "factory" || operation === "tech");
            if (!guardedIncome || (operation !== "refinery" && operation !== "miner" && !allowExtendedStructureForecast)) return CASH_FORECAST_TICKS;
            const buildTicks = campaignBuildTicks(game, operation === "miner" ? factories : yards, rule.cost, rule.buildTimeMultiplier);
            return Math.max(CASH_FORECAST_TICKS, Math.min(INCOME_WINDOW, buildTicks ?? CASH_FORECAST_TICKS));
        };
        const unreserved = data.credits - CAMPAIGN_QUEUES.reduce((cost, queue) => cost + remainingQueueCost(
            queue === QueueType.Vehicles ? vehicle : queue === QueueType.Structures ? structure : production.getQueueData(queue)), 0);
        const scaleFactory = () => factory && tank && canSupplyAddedFactory(game, vehicle, factories, yards, factory, tank,
            unreserved, incomePerTick, reserveCredits);
        const pending = this.pendingDevelopment;
        if (pending) {
            const rule = candidateRules[pending.operation];
            const scalingStillViable = !pending.scaled || (limits.scaleSafely && (pending.operation !== "factory" || scaleFactory()));
            if (rule && tick < pending.until && scalingStillViable) {
                return { operation: pending.operation, forecastTicks: forecast(pending.operation, rule) };
            }
            this.deferred.set(pending.operation, tick + INVESTMENT_WINDOW);
            this.pendingDevelopment = undefined;
        }

        const offer = (operation: CampaignDevelopment, rule: UnitData["rules"], scaled = false): DevelopmentChoice | undefined => {
            if (tick < (this.deferred.get(operation) ?? -Infinity)) return;
            const forecastTicks = forecast(operation, rule);
            if (!canFundCampaignDevelopment(unreserved, incomePerTick, rule.cost, reserveCredits, forecastTicks)) return;
            const waitTicks = operation === "miner" && !vehicle.items.every(item => CORE_ARMOR.has(item.rules.name)) ? undefined :
                queueWaitTicks(game, operation === "miner" ? vehicle : structure, operation === "miner" ? factories : yards);
            if (waitTicks === undefined || (waitTicks > 0 && data.power?.isLowPower)) return;
            this.pendingDevelopment = { operation, scaled, waitingForSlot: waitTicks > 0,
                until: tick + Math.max(INVESTMENT_WINDOW, waitTicks + ASSESS_INTERVAL) };
            return { operation, forecastTicks };
        };

        const patches = getVisibleResourcePatches(game, data).filter(patch => patch.isSafe);
        const conyardPositions = game
            .getVisibleUnits(data.name, "self", (r) => r.constructionYard)
            .map((id) => game.getUnitData?.(id)?.tile)
            .filter((t): t is { rx: number; ry: number } => Boolean(t));
        const refineryPositions = game
            .getVisibleUnits(data.name, "self", (r) => r.refinery)
            .map((id) => game.getUnitData?.(id)?.tile)
            .filter((t): t is { rx: number; ry: number } => Boolean(t));
        // Relocated ConYard at an unserved rich patch without a nearby refinery must immediately unlock an expansion refinery.
        const conyardExpansion =
            Boolean(refinery && refineries >= 2 && refineries < 5 && factories >= 1) &&
            conyardPositions.some(
                (cy) =>
                    !refineryPositions.some((ref) => (ref.rx - cy.rx) ** 2 + (ref.ry - cy.ry) ** 2 <= 144) &&
                    patches.some(
                        (patch) =>
                            !patch.isServed &&
                            patch.oreValue + patch.gemValue >= 1200 &&
                            (patch.center.x - cy.rx) ** 2 + (patch.center.y - cy.ry) ** 2 <= 196,
                    ),
            );
        if (conyardExpansion && refinery) {
            const choice = offer("refinery", refinery);
            if (choice) return choice;
        }
        const servedValue = patches.filter(patch => patch.isServed).reduce((total, patch) => total + patch.oreValue + patch.gemValue, 0);
        const reachableExpansion = patches.some(patch => !patch.isServed && patch.distToRefinery <= 18 &&
            patch.oreValue + patch.gemValue >= (refinery?.cost ?? Infinity));
        const urgentSecondFactory = !!factory && factories === 1 && miners >= 4;
        if (!urgentSecondFactory && refinery && refineries < 3 &&
            (limits.transitionSite || refineries === 1 && servedValue >= refinery.cost ||
                reachableExpansion && servedValue < refinery.cost * 2)) {
            const choice = offer("refinery", refinery);
            if (choice) return choice;
        }
        const nearbyOpenValue =
            isSovietCountry(data.country?.name) && miners === 3 && tick >= 7200
                ? patches
                      .filter((patch) => !patch.isServed && patch.distToRefinery <= 42)
                      .reduce((total, patch) => total + patch.oreValue + patch.gemValue, 0)
                : 0;
        if (miner && miners < 4 && refineries >= 2 && armor >= (miners === 2 ? 3 : 5) && servedValue + nearbyOpenValue >= miner.cost * miners) {
            const choice = offer("miner", miner);
            if (choice) return choice;
        }

        const armoredThreat = enemies.some(enemy => enemy.name === "HTNK" || enemy.name === "APOC");
        if (tech?.name === "GATECH" && !hasLab && miners >= 2 && armor >= 6 && armoredThreat) {
            const choice = offer("tech", tech);
            if (choice) return choice;
        }
        const supplyingArmor = vehicle.status === QueueStatus.Active && vehicle.items.some(item => CORE_ARMOR.has(item.rules.name));
        const readyForSecondFactory = !!factory && tick >= 5600 && factories === 1 && (
            (miners >= 3 && armor >= 4 && (supplyingArmor || data.credits >= 1400) && (incomePerTick * INVESTMENT_WINDOW >= factory.cost * 0.3 || data.credits >= 1900)) ||
            shouldReadyUrgentSecondFactory(miners, armor, data.credits, incomePerTick, INVESTMENT_WINDOW, factory.cost)
        );
        if (factory && factories < 3 && miners >= 3 &&
            ((armor >= 4 && supplyingArmor && incomePerTick * INVESTMENT_WINDOW >= factory.cost / 2) || readyForSecondFactory ||
                (tick >= 7200 && factories === 2 && miners >= 5 && armor >= 6 && data.credits >= 2500))) {
            const choice = offer("factory", factory);
            if (choice) return choice;
        }

        if (!limits.scaleSafely) return undefined;
        const factoryPriority = factory && (supplyingArmor || (tick >= 5600 && factories <= 2 && data.credits >= 1500)) && (armor >= 4 || urgentSecondFactory)
            ? getLateWarFloatingFactoryPriority(game, factories, refineries, miners, data.credits) ?? 0 : 0;
        const options = [
            { operation: "tech", rule: tech, priority: tech?.name === "GATECH" && !hasLab
                ? getBrutalMidLateRadarPriority(game, data, tech.name, 0, refineries, factories, miners, armor, data.credits, false) ?? 0 : 0 },
            { operation: "refinery", rule: refinery, priority: !urgentSecondFactory && refinery && refinery.freeUnit === miner?.name && refineries >= 2 &&
                (reachableExpansion || servedValue >= refinery.cost)
                ? getBrutalThirdRefineryBoost(game, refineries, factories, miners, armor, data.credits, false, data) ?? 0 : 0 },
            { operation: "miner", rule: miner, priority: miner && refineries >= 2 && servedValue >= miner.cost * miners
                ? getHighScalingMinerPriority(game, data, miners, refineries, armor, false, true) : 0 },
            { operation: "factory", rule: factory, priority: factoryPriority > 0 && (urgentSecondFactory || scaleFactory()) ? factoryPriority : 0 },
        ] satisfies { operation: CampaignDevelopment; rule?: UnitData["rules"]; priority: number }[];
        for (const { operation, rule, priority } of options.sort((a, b) => b.priority - a.priority)) {
            if (!rule || priority <= 0) continue;
            const choice = offer(operation, rule, true);
            if (choice) return choice;
        }
    }
}
