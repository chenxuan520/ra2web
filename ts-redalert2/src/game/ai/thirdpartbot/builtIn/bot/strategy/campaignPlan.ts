import { Coords } from "@/game/Coords";
import { BuildStatus } from "@/game/gameobject/Building";
import { GameApi, ObjectType, PlayerData, QueueStatus, QueueType, UnitData, Vector2, ZoneType } from "../../game-api";
import { getVisibleResourcePatches } from "../logic/building/baseStretchPlacement";
import type { SupabotContext } from "../logic/common/context";
import { estimatedCombatWeapons, isObservedLivingUnit } from "../logic/common/observedUnit";
import { isSovietCountry } from "./basicInfantryBudget";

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
    private committedUntil = -Infinity;
    private previousDevelopment?: CampaignDevelopment;
    private previousAssets = "";
    private readonly deferred = new Map<CampaignDevelopment, number>();
    private incomeValues?: readonly [number, number];
    private previousCargo = new Map<number, number>();
    private enemyPositions = new Map<number, Vector2>();
    private deposits: { tick: number; value: number }[] = [];
    private previous?: BrutalCampaignPlan;

    update({ game, player }: Pick<SupabotContext, "game" | "player">): BrutalCampaignPlan {
        const tick = game.getCurrentTick();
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
        const core = units.filter(isCore);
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
        const reserveCredits = intent === "defend" || intent === "recover" ? tankCost :
            intent === "develop" && core.length >= 3 ? Math.floor(tankCost / 2) : 0;
        const hasLab = units.some(unit => BATTLE_LABS.has(unit.name));
        const assetsKey = `${refineries.length}:${factories.length}:${miners.length}:${hasLab}`;
        if (assetsKey !== this.previousAssets) this.deferred.clear();
        const development = intent === "develop" ? this.chooseDevelopment(game, data, player.production, {
            refineries: refineries.length, factories: factories.length, miners: miners.length, armor: core.length,
            incomePerTick, reserveCredits, assetsKey, rules, enemies, hasLab,
        }) : undefined;
        if (development !== this.previousDevelopment || assetsKey !== this.previousAssets) {
            this.committedUntil = tick + INVESTMENT_WINDOW;
            this.previousDevelopment = development;
            this.previousAssets = assetsKey;
        }

        const pressureReady = !development && core.length >= 4 && miners.length >= 2 &&
            (enemies.some(isCore) || core.length >= 6);
        this.previous = { intent: intent === "develop" && pressureReady ? "press" : intent,
            homeThreat, reserveCredits, incomePerTick, development };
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
            if (prior && value === 0 && refineries.some(ref => pointOf(ref).distanceTo(pointOf(miner)) <= 7)) {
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
        refineries: number; factories: number; miners: number; armor: number; incomePerTick: number;
        reserveCredits: number; assetsKey: string; rules: UnitData["rules"][]; enemies: UnitData[]; hasLab: boolean;
    }): CampaignDevelopment | undefined {
        const { refineries, factories, miners, armor, incomePerTick, reserveCredits, assetsKey, rules, enemies, hasLab } = limits;
        if (!factories || !refineries || !miners || armor < 2) return undefined;
        const tick = game.getCurrentTick();
        const affordable = (rule: UnitData["rules"], incomeFraction = 0) =>
            data.credits + incomePerTick * INVESTMENT_WINDOW * incomeFraction >= rule.cost + reserveCredits;
        const refinery = rules.find(rule => rule.refinery);
        const miner = rules.find(rule => rule.harvester);
        const factory = rules.find(rule => rule.weaponsFactory);
        const tech = rules.find(rule => BATTLE_LABS.has(rule.name));
        const structure = production.getQueueData(QueueType.Structures);
        const vehicle = production.getQueueData(QueueType.Vehicles);
        if (structure.items.some(item => item.rules.refinery)) return "refinery";
        if (structure.items.some(item => item.rules.weaponsFactory)) return "factory";
        if (structure.items.some(item => BATTLE_LABS.has(item.rules.name))) return "tech";
        if (vehicle.items.some(item => item.rules.harvester) && miners >= 2) return "miner";
        if (this.previousDevelopment && assetsKey === this.previousAssets) {
            if (tick < this.committedUntil) return this.previousDevelopment;
            this.deferred.set(this.previousDevelopment, tick + INVESTMENT_WINDOW);
        }

        const available = (operation: CampaignDevelopment) => tick >= (this.deferred.get(operation) ?? -Infinity);

        const patches = getVisibleResourcePatches(game, data).filter(patch => patch.isSafe);
        const servedValue = patches.filter(patch => patch.isServed).reduce((total, patch) => total + patch.oreValue + patch.gemValue, 0);
        const reachableExpansion = patches.some(patch => !patch.isServed && patch.distToRefinery <= 18 &&
            patch.oreValue + patch.gemValue >= (refinery?.cost ?? Infinity));
        if (refinery && available("refinery") && refineries < 3 && structure.status === QueueStatus.Idle && affordable(refinery, 0.5) &&
            (refineries === 1 && servedValue >= refinery.cost || reachableExpansion && servedValue < refinery.cost * 2)) return "refinery";
        if (miner && available("miner") && miners < 4 && refineries >= 2 && armor >= (miners === 2 ? 3 : 5) &&
            servedValue >= miner.cost * miners && affordable(miner, 0.5)) return "miner";

        const armoredThreat = enemies.some(enemy => enemy.name === "HTNK" || enemy.name === "APOC");
        if (tech && available("tech") && !hasLab && miners >= 3 && armor >= 6 && armoredThreat && affordable(tech)) return "tech";
        const supplyingArmor = vehicle.status === QueueStatus.Active && vehicle.items.some(item => CORE_ARMOR.has(item.rules.name));
        if (factory && available("factory") && factories < 3 && miners >= 3 && armor >= 4 && supplyingArmor &&
            incomePerTick * INVESTMENT_WINDOW >= factory.cost / 2 && affordable(factory)) return "factory";
    }
}
