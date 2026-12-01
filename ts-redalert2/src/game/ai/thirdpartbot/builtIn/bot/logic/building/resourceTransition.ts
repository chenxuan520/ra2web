import { BuildStatus } from "@/game/gameobject/Building";
import { GameApi, PlayerData, TechnoRules, Tile, UnitData, Vector2 } from "../../../game-api";
import { sp } from "../../strategy/params";
import { getBrutalRefineryPlacement, getVisibleResourcePatches, type VisibleResourcePatch } from "./baseStretchPlacement";

const SURVEY_INTERVAL = 180;
const DELIVERY_WINDOW = 1200;
const ROUTE_NODE_LIMIT = 128;
const MAX_RESOURCE_TILES = 8;

const sameTile = (a: Tile, b: Tile) => a.rx === b.rx && a.ry === b.ry;
const key = (tile: Tile) => `${tile.rx},${tile.ry}`;
const gridDistance = (a: Tile, b: Tile) => Math.max(Math.abs(a.rx - b.rx), Math.abs(a.ry - b.ry));
const cargoOf = (miner: UnitData) => Number.isFinite(miner.harvestedOre) && Number.isFinite(miner.harvestedGems)
    ? miner.harvestedOre! + miner.harvestedGems! : undefined;

export interface ResourceTransitionPlan {
    readonly id: number;
    readonly patch: Vector2;
    readonly refineryId?: number;
    readonly site?: { readonly name: string; readonly tile: Tile };
    readonly gather?: { readonly minerId: number; readonly tile: Tile };
}

type Dock = {
    origin: Tile;
    entrance: Tile;
    unload: Tile;
    width: number;
    height: number;
    refineryId?: number;
    construction?: ResourceTransitionPlan["site"];
};
type VerifiedLoad = {
    tile: Tile;
    contributors: ReadonlySet<string>;
    lane: Tile[];
    storage: number;
    speed: UnitData["rules"]["speedType"];
    kind: "ore" | "gems";
};
type Transition = {
    id: number;
    until: number;
    dock: Dock;
    load: VerifiedLoad;
    patch: Vector2;
    worker?: { id: number; cargo: number; loadedOnPatch: boolean };
};
type Survey = {
    game: GameApi;
    player: PlayerData;
    miners: UnitData[];
    refineries: UnitData[];
    enemies: UnitData[];
    refineryRule?: TechnoRules;
};

function groundIsSafe(game: GameApi, player: string, enemies: UnitData[]) {
    const danger = sp(game, player, 'economy.gemThreatRadius');
    const armed = enemies.filter(enemy => enemy.rules.primary || enemy.rules.secondary);
    return (tile: Tile) => !tile.onBridgeLandType && game.mapApi.isVisibleTile(tile, player) &&
        !armed.some(enemy => gridDistance(tile, enemy.tile) <= danger);
}

function dockAt(game: GameApi, origin: Tile, width: number, height: number, miner: UnitData,
    safe: (tile: Tile) => boolean): Dock | undefined {
    const map = game.mapApi;
    if (width < 1 || height < 1 || miner.rules.speedType === undefined) return;
    // ReturnOreTask uses the last column of the foundation. Keep the exterior
    // queueing cell and the actual unload cell distinct.
    const y = origin.ry + Math.floor(height / 2);
    const unload = map.getTile(origin.rx + width - 1, y);
    const entrance = map.getTile(origin.rx + width, y);
    if (!unload || !entrance || !safe(unload) || !safe(entrance) ||
        !map.isPassableTile(unload, miner.rules.speedType, false, false) ||
        !map.isPassableTile(entrance, miner.rules.speedType, false, false) ||
        Math.abs(unload.z - entrance.z) > 1) return;
    return { origin, unload, entrance, width, height };
}

function groundPath(game: GameApi, miner: UnitData, from: Tile, to: Tile, maxLength: number,
    traversable: (tile: Tile) => boolean): Tile[] | undefined {
    if (!traversable(from) || !traversable(to) || gridDistance(from, to) >= maxLength) return;
    if (sameTile(from, to)) return [from];
    const safeNode = (node: { tile: Tile; onBridge?: boolean }) => !node.onBridge && traversable(node.tile);
    const path = game.mapApi.findPath(miner.rules.speedType, { tile: from, onBridge: false }, { tile: to, onBridge: false }, {
        bestEffort: false, maxExpandedNodes: ROUTE_NODE_LIMIT, excludeNodes: node => !safeNode(node),
    });
    if (path.length <= maxLength && path.every(safeNode) && path.some(node => sameTile(node.tile, from)) &&
        path.some(node => sameTile(node.tile, to))) return path.map(node => node.tile);
}

function proveLoad(game: GameApi, miner: UnitData, dock: Dock, patch: VisibleResourcePatch, maxLength: number,
    safe: (tile: Tile) => boolean): VerifiedLoad | undefined {
    const canTravel = (tile: Tile) => safe(tile) &&
        !(tile.rx >= dock.origin.rx && tile.rx < dock.origin.rx + dock.width &&
          tile.ry >= dock.origin.ry && tile.ry < dock.origin.ry + dock.height);
    const nearby = patch.tiles.filter(resource => gridDistance(resource.tile, dock.entrance) < maxLength && canTravel(resource.tile));
    const kinds = (patch.isGem ? ["gems", "ore"] as const : ["ore", "gems"] as const)
        .filter(kind => nearby.reduce((sum, tile) => sum + tile[kind], 0) >= miner.rules.storage);
    if (!kinds.length || !groundPath(game, miner, dock.entrance, dock.unload, 2, safe) ||
        !groundPath(game, miner, dock.unload, dock.entrance, 2, safe)) return;
    for (const kind of kinds) {
        const richest = nearby.filter(tile => tile[kind] > 0).sort((a, b) => b[kind] - a[kind] ||
            gridDistance(a.tile, dock.entrance) - gridDistance(b.tile, dock.entrance) ||
            a.tile.rx - b.tile.rx || a.tile.ry - b.tile.ry);
        const verified: Tile[] = [];
        const lane = new Map<string, Tile>([[key(dock.unload), dock.unload]]);
        let bails = 0;
        for (const resource of richest.slice(0, MAX_RESOURCE_TILES)) {
            const outbound = groundPath(game, miner, dock.entrance, resource.tile, maxLength, canTravel);
            const inbound = outbound && groundPath(game, miner, resource.tile, dock.entrance, maxLength, canTravel);
            if (!outbound || !inbound) continue;
            for (const tile of [...outbound, ...inbound]) lane.set(key(tile), tile);
            verified.push(resource.tile);
            bails += resource[kind];
            if (bails >= miner.rules.storage) {
                return { tile: verified[0], contributors: new Set(verified.map(key)), lane: [...lane.values()],
                    storage: miner.rules.storage, speed: miner.rules.speedType, kind };
            }
        }
    }
}

function safeMiner(miner: UnitData, game: GameApi, player: string): boolean {
    return miner.canMove === true && !miner.onBridge && !miner.isWarpedOut && miner.rules.storage > 0 &&
        miner.rules.speedType !== undefined && miner.maxHitPoints! > 0 &&
        miner.hitPoints! >= miner.maxHitPoints! * sp(game, player, 'economy.gemMinerHpRatio');
}

function readyDock(survey: Survey, refinery: UnitData, miner: UnitData, safe: (tile: Tile) => boolean): Dock | undefined {
    if (!refinery.foundation || Number(refinery.buildStatus) !== BuildStatus.Ready || refinery.isPoweredOn === false ||
        !(refinery.hitPoints! > 0) || refinery.isWarpedOut ||
        (Array.isArray(miner.rules.dock) && !miner.rules.dock.includes(refinery.name))) return;
    const dock = dockAt(survey.game, refinery.tile, refinery.foundation.width, refinery.foundation.height, miner, safe);
    return dock && { ...dock, refineryId: refinery.id };
}

/** A bounded inspection that leaves ordinary mining in charge without a verified transition. */
export class ResourceTransitionPlanner {
    private nextSurvey = 0;
    private transition?: Transition;
    private proposed?: Transition;
    private completed?: { tick: number; patch: Vector2 };

    update(survey: Survey, allowed: boolean): ResourceTransitionPlan | undefined {
        const { game, player, miners, refineries, enemies } = survey;
        const tick = game.getCurrentTick();
        if (!allowed || miners.length < 2 || refineries.length < 2 ||
            tick < sp(game, player.name, 'economy.safeRefineryExpansionTick') ||
            !game.mapApi.findPath || !game.mapApi.isPassableTile || !game.mapApi.isVisibleTile || !game.mapApi.getTileResourceData) {
            this.transition = undefined;
            this.proposed = undefined;
            return;
        }
        const safe = groundIsSafe(game, player.name, enemies);
        const laneIsUsable = (task: Transition) => task.load.lane.every(tile =>
            safe(tile) && game.mapApi.isPassableTile(tile, task.load.speed, false, false));
        if (this.proposed && (!laneIsUsable(this.proposed) || !this.hasOutstandingLoad(game, this.proposed.load))) this.proposed = undefined;
        if (this.transition) {
            const task = this.transition;
            if (tick < task.until && laneIsUsable(task) && (task.worker || this.hasOutstandingLoad(game, task.load))) {
                const plan = this.advance(survey, task, safe);
                if (plan) return plan;
            }
            this.transition = undefined;
            this.nextSurvey = tick + SURVEY_INTERVAL;
        }
        if (tick >= this.nextSurvey) {
            this.nextSurvey = tick + SURVEY_INTERVAL;
            const found = this.survey(survey, safe);
            this.proposed = found?.dock.construction ? found : undefined;
            this.transition = found?.worker ? found : undefined;
        }
        if (this.transition) return this.directive(this.transition);
        // Placement preview alone does not commit funds or move a harvester.
    }

    private hasOutstandingLoad(game: GameApi, load: VerifiedLoad) {
        return load.lane.reduce((bails, tile) => bails + (load.contributors.has(key(tile))
            ? game.mapApi.getTileResourceData(tile)?.[load.kind] ?? 0 : 0), 0) >= load.storage;
    }

    candidateSite() { return this.proposed?.dock.construction; }

    fund(tick: number, completionTicks: number): ResourceTransitionPlan | undefined {
        if (!this.proposed) return;
        this.transition = { ...this.proposed, until: tick + completionTicks + DELIVERY_WINDOW };
        this.proposed = undefined;
        return this.directive(this.transition);
    }

    private directive(task: Transition): ResourceTransitionPlan {
        return { id: task.id, patch: task.patch, refineryId: task.dock.refineryId, site: task.dock.construction,
            gather: task.worker ? { minerId: task.worker.id, tile: task.load.tile } : undefined };
    }

    private advance(survey: Survey, task: Transition, safe: (tile: Tile) => boolean): ResourceTransitionPlan | undefined {
        const { game, player, miners, refineries } = survey;
        const worker = task.worker;
        if (!worker && task.dock.refineryId !== undefined) {
            const built = refineries.find(ref => ref.id === task.dock.refineryId);
            const miner = miners.find(m => safeMiner(m, game, player.name));
            if (!built || !miner || !readyDock(survey, built, miner, safe)) return;
            task.worker = this.chooseWorker(survey, task.load, safe);
            return this.directive(task);
        }
        if (!worker) {
            const built = refineries.find(ref => sameTile(ref.tile, task.dock.origin));
            if (!built || Number(built.buildStatus) !== BuildStatus.Ready) {
                const site = task.dock.construction;
                return site && (!built ? game.canPlaceBuilding(player.name, site.name, site.tile) : true) ? this.directive(task) : undefined;
            }
            const miner = miners.find(m => safeMiner(m, game, player.name));
            if (!miner) return;
            const dock = readyDock(survey, built, miner, safe);
            const patch = getVisibleResourcePatches(game, player).find(p => p.isSafe &&
                p.tiles.some(resource => task.load.contributors.has(key(resource.tile))));
            if (!dock || !patch) return;
            const load = proveLoad(game, miner, dock, patch, sp(game, player.name, 'economy.refineryServiceRadius') * 2, safe);
            if (!load) return;
            task.dock = dock;
            task.load = load;
            task.until = game.getCurrentTick() + DELIVERY_WINDOW;
            task.worker = this.chooseWorker(survey, load, safe);
            return this.directive(task);
        }

        const miner = miners.find(unit => unit.id === worker.id);
        const refinery = refineries.find(unit => unit.id === task.dock.refineryId);
        if (!miner || !refinery || !safeMiner(miner, game, player.name) ||
            !readyDock(survey, refinery, miner, safe) || !safe(miner.tile)) return;
        const cargo = cargoOf(miner);
        if (cargo === undefined) return;
        if (cargo > worker.cargo && task.load.contributors.has(key(miner.tile))) worker.loadedOnPatch = true;
        if (worker.loadedOnPatch && worker.cargo > 0 && cargo === 0 && sameTile(miner.tile, task.dock.unload)) {
            this.completed = { tick: game.getCurrentTick(), patch: task.patch };
            return;
        }
        worker.cargo = cargo;
        if (!worker.loadedOnPatch && !this.hasOutstandingLoad(game, task.load)) return;
        return this.directive(task);
    }

    private chooseWorker(survey: Survey, load: VerifiedLoad, safe: (tile: Tile) => boolean): Transition["worker"] {
        const { game, player } = survey;
        const candidates = survey.miners.filter(miner => safeMiner(miner, game, player.name) && safe(miner.tile) &&
            miner.rules.storage === load.storage && miner.rules.speedType === load.speed &&
            (load.contributors.has(key(miner.tile)) || (miner.isIdle && cargoOf(miner) === 0)))
            .sort((a, b) => gridDistance(a.tile, load.tile) - gridDistance(b.tile, load.tile) || a.id - b.id);
        const miner = candidates.slice(0, 2).find(unit => load.contributors.has(key(unit.tile)) ||
            groundPath(game, unit, unit.tile, load.tile, sp(game, player.name, 'economy.refineryServiceRadius') * 2, safe));
        const cargo = miner && cargoOf(miner);
        if (miner && cargo !== undefined) return { id: miner.id, cargo, loadedOnPatch: false };
    }

    private survey(survey: Survey, safe: (tile: Tile) => boolean): Transition | undefined {
        const { game, player, miners, refineries, refineryRule } = survey;
        const tick = game.getCurrentTick();
        const miner = miners.find(unit => safeMiner(unit, game, player.name));
        if (!miner) return;
        const radius = sp(game, player.name, 'economy.refineryServiceRadius');
        const docks = refineries.flatMap(ref => readyDock(survey, ref, miner, safe) ?? []);
        if (docks.length < 2) return;
        const patches = getVisibleResourcePatches(game, player).filter(patch => patch.isSafe);
        // A genuine short usable full load still covers the ordinary operation.
        const nearby = patches.filter(patch => patch.isServed).sort((a, b) => a.distToRefinery - b.distToRefinery);
        if (nearby.slice(0, 2).some(patch => docks.some(dock => proveLoad(game, miner, dock, patch, radius, safe)))) return;
        const recentlyUsed = this.completed && tick - this.completed.tick < DELIVERY_WINDOW ? this.completed.patch : undefined;
        const candidates = patches.filter(patch => patch.oreValue + patch.gemValue > 0 && patch.distToRefinery <= radius * 3 &&
            (!recentlyUsed || recentlyUsed.distanceTo(patch.center) > radius))
            .sort((a, b) => a.distToRefinery - b.distToRefinery || b.oreValue + b.gemValue - a.oreValue - a.gemValue || a.id.localeCompare(b.id));
        for (const patch of candidates.slice(0, 2)) {
            let establishedService = false;
            for (const dock of docks) {
                const load = proveLoad(game, miner, dock, patch, radius * 2, safe);
                establishedService ||= !!load;
                const worker = load && this.chooseWorker(survey, load, safe);
                if (load && worker) return { id: tick, until: tick + DELIVERY_WINDOW, dock, patch: patch.center, load, worker };
            }
            if (establishedService || !refineryRule || refineries.length >= 3 ||
                !game.getBuildingPlacementData || !game.canPlaceBuilding || patch.oreValue + patch.gemValue < refineryRule.cost * 2) continue;
            const suggestion = getBrutalRefineryPlacement(game, player, refineryRule, patch);
            const tile = suggestion && game.mapApi.getTile(suggestion.rx, suggestion.ry);
            const foundation = game.getBuildingPlacementData(refineryRule.name)?.foundation;
            if (!tile || !safe(tile) || !foundation) continue;
            const dock = dockAt(game, tile, foundation.width, foundation.height, miner, safe);
            const load = dock && proveLoad(game, miner, dock, patch, radius * 2, safe);
            if (dock && load) return { id: tick, until: tick + DELIVERY_WINDOW,
                dock: { ...dock, construction: { name: refineryRule.name, tile } }, patch: patch.center, load };
        }
    }
}
