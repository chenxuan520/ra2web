import { describe, expect, test } from "bun:test";
import { ObjectType } from "@/engine/type/ObjectType";
import { BuildStatus } from "@/game/gameobject/Building";
import { ZoneType } from "@/game/gameobject/unit/ZoneType";
import { Vector2 } from "@/game/math/Vector2";
import { QueueStatus, QueueType } from "@/game/player/production/ProductionQueue";
import type { SupabotContext } from "@/game/ai/thirdpartbot/builtIn/bot/logic/common/context";
import { BrutalCampaignPlanner } from "@/game/ai/thirdpartbot/builtIn/bot/strategy/campaignPlan";

function fixture() {
    const planner = new BrutalCampaignPlanner();
    const player = { name: "ally", country: { name: "Americans" }, credits: 5200, startLocation: new Vector2(24, 24) };
    const hit = { rules: { damage: 65 }, projectileRules: { isAntiGround: true }, maxRange: 5 };
    const queueItems = new Map<number, { rules: { name: string; harvester?: boolean; refinery?: boolean }; quantity?: number;
        creditsEach?: number; creditsSpent?: number }[]>();
    const queueStatus = new Map<QueueType, QueueStatus>();
    const yard = { id: 1, name: "GACNST", type: ObjectType.Building, tile: { rx: 24, ry: 24 },
        buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "GACNST", constructionYard: true } };
    const ref = { id: 2, name: "GAREFN", type: ObjectType.Building, tile: { rx: 24, ry: 20 },
        buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "GAREFN", refinery: true, cost: 2000, buildTimeMultiplier: 1 } };
    const factory = { id: 3, name: "GAWEAP", type: ObjectType.Building, tile: { rx: 27, ry: 26 },
        buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "GAWEAP", weaponsFactory: true, cost: 2000, buildTimeMultiplier: 1 } };
    const miner = { id: 4, name: "CMIN", type: ObjectType.Vehicle, tile: { rx: 26, ry: 22 },
        zone: ZoneType.Ground, hitPoints: 1000, harvestedOre: 0, harvestedGems: 0,
        rules: { name: "CMIN", harvester: true, cost: 1400, buildTimeMultiplier: 1 } };
    const tank = (id: number, x: number, y: number, name = "MTNK") => ({
        id, name, type: ObjectType.Vehicle, tile: { rx: x, ry: y }, zone: ZoneType.Ground, hitPoints: 300, maxHitPoints: 300,
        primaryWeapon: hit, rules: { name, type: ObjectType.Vehicle, isSelectableCombatant: true,
            speed: 7, primary: "105mm", cost: 700, buildTimeMultiplier: 1 },
    });
    const own: any[] = [yard, ref, factory, miner, tank(5, 27, 24)];
    const available = [ref.rules, factory.rules, miner.rules, tank(0, 0, 0).rules];
    const enemies: ReturnType<typeof tank>[] = [];
    const ore = Array.from({ length: 20 }, (_, i) => ({ tile: { rx: 21 + i % 5, ry: 18 + Math.floor(i / 5) }, ore: 8, gems: 0 }));
    let tick = 0;
    const context = {
        game: {
            getCurrentTick: () => tick,
            getPlayerData: () => player,
            getGeneralRules: () => ({ buildSpeed: 0.7, multipleFactory: 0.8 }),
            getBaseTickRate: () => 15,
            getVisibleUnits: (_name: string, owner: string, filter = (_rules: any) => true) =>
                (owner === "self" ? own : enemies).filter(unit => filter(unit.rules)).map(unit => unit.id),
            getUnitData: (id: number) => [...own, ...enemies].find(unit => unit.id === id),
            mapApi: { getAllTilesResourceData: () => ore, isVisibleTile: () => true },
        },
        player: { name: player.name, production: {
            getAvailableObjects: () => available,
            getQueueData: (type: QueueType) => {
                const items = queueItems.get(type) ?? [];
                return { status: queueStatus.get(type) ?? (items.length ? QueueStatus.Active : QueueStatus.Idle), items };
            },
        } },
    } as unknown as SupabotContext;
    return { player, own, available, enemies, ore, ref, factory, miner, tank, queueItems, queueStatus, at: (n: number) => {
        tick = n;
        return planner.update(context);
    } };
}

function minerDevelopmentFixture(armor = 4) {
    const f = fixture();
    f.own.push({ ...f.ref, id: 12 }, { ...f.miner, id: 13 });
    for (let i = 1; i < armor; i++) f.own.push(f.tank(20 + i, 25 + i, 24));
    return f;
}

function matureFixture(factories: number, refineries: number, miners: number, armor: number) {
    const f = fixture();
    const addCopies = (record: { id: number }, count: number, startId: number) => {
        const copies = Array.from({ length: count - 1 }, (_, i) => ({ ...record, id: startId + i }));
        f.own.push(...copies);
        return copies;
    };
    addCopies(f.factory, factories, 10);
    addCopies(f.ref, refineries, 20);
    const miningFleet = [f.miner, ...addCopies(f.miner, miners, 30)] as (typeof f.miner)[];
    for (let i = 1; i < armor; i++) f.own.push(f.tank(40 + i, 25 + i, 24));
    return { ...f, miningFleet };
}

describe("V7 mature development through the campaign ledger", () => {
    test.each([3, 4])("a fourth or fifth factory requires proved capacity and paid tank delivery, with %i standing factories", factories => {
        const run = (deliversOre: boolean, unpaidOther = 0) => {
            const f = matureFixture(factories, 3, 6, 6);
            f.player.credits = factories === 3 ? 3900 : 4500;
            const head = f.tank(0, 0, 0);
            f.queueItems.set(QueueType.Vehicles, [{ rules: head.rules, quantity: 1, creditsEach: 700, creditsSpent: 350 }]);
            if (unpaidOther) f.queueItems.set(QueueType.Armory, [{ rules: { name: "TESLA" }, quantity: 1, creditsEach: 1500,
                creditsSpent: 1500 - unpaidOther }]);
            f.at(11700);
            if (deliversOre) for (const miner of f.miningFleet) miner.harvestedOre = 20;
            f.at(12150);
            for (const miner of f.miningFleet) miner.harvestedOre = 0;
            return { f, plan: f.at(12600) };
        };
        const funded = run(true);
        expect(funded.plan).toMatchObject({ development: "factory", reserveCredits: 700, incomePerTick: 2.5 });
        expect(run(false).plan.development).toBeUndefined();
        expect(run(true, 700).plan.development).toBeUndefined();

        funded.f.player.credits -= 700;
        expect(funded.f.at(12624).development).toBeUndefined();
        funded.f.queueItems.set(QueueType.Structures, [{ rules: funded.f.factory.rules, quantity: 1,
            creditsEach: 2000, creditsSpent: 100 }]);
        expect(funded.f.at(12648).development).toBe("factory");
    });

    test("a cash-ready Allied lab can use the V7 maturity path without Soviet armor contact", () => {
        const run = (credits: number) => {
            const f = matureFixture(2, 2, 3, 4);
            f.player.credits = credits;
            f.available.push({ name: "GATECH", cost: 2000, buildTimeMultiplier: 1 } as typeof f.factory.rules);
            return f.at(7200);
        };
        expect(run(2700)).toMatchObject({ development: "tech", reserveCredits: 700 });
        expect(run(2699).development).toBeUndefined();
    });

    test("a served resource pool can fund a V7 fourth refinery or a fifth paid miner without changing the reserve", () => {
        const refinery = matureFixture(2, 3, 4, 6);
        Object.assign(refinery.ref.rules, { freeUnit: "CMIN" });
        for (const tile of refinery.ore) tile.ore = 20;
        expect(refinery.at(8400)).toMatchObject({ development: "refinery", reserveCredits: 700 });

        const miner = matureFixture(2, 2, 4, 8);
        miner.available.splice(0, 1);
        for (const tile of miner.ore) tile.ore = 20;
        expect(miner.at(8400)).toMatchObject({ development: "miner", reserveCredits: 700 });

        const shallow = matureFixture(2, 2, 4, 8);
        shallow.available.splice(0, 1);
        expect(shallow.at(8400).development).toBeUndefined();
    });
});

describe("a shared Brutal campaign plan", () => {
    test("a guarded miner investment forecasts its actual build while keeping the full tank reserve", () => {
        const setup = (guards: number) => {
            const f = minerDevelopmentFixture(guards);
            f.player.credits = 1800;
            f.own.push({ ...f.ref, id: 30, name: "CAOILD", rules: { name: "CAOILD", produceCashAmount: 50, produceCashDelay: 100 } });
            return f;
        };
        expect(setup(4).at(0)).toMatchObject({ development: "miner", developmentForecastTicks: 864,
            reserveCredits: 700, incomePerTick: 0.5 });
        expect(setup(3).at(0).development).toBeUndefined();

        const committed = setup(4);
        committed.queueItems.set(QueueType.Infantry, [{ rules: { name: "E1" }, quantity: 1, creditsEach: 200, creditsSpent: 0 }]);
        expect(committed.at(0).development).toBeUndefined();

        const threatened = setup(4);
        threatened.enemies.push(threatened.tank(31, 28, 24, "HTNK"));
        expect(threatened.at(0).development).toBeUndefined();
    });

    test("waits for an eligible tank past the old deadline and notices the first idle slot between assessments", () => {
        const f = minerDevelopmentFixture();
        const tank = f.tank(0, 0, 0);
        f.queueItems.set(QueueType.Vehicles, [{ rules: tank.rules, quantity: 1, creditsEach: 700, creditsSpent: 0 }]);
        expect(f.at(0).development).toBe("miner");
        expect(f.at(360).development).toBe("miner");
        f.queueStatus.set(QueueType.Vehicles, QueueStatus.Ready);
        expect(f.at(432).development).toBe("miner");

        f.queueStatus.set(QueueType.Vehicles, QueueStatus.Idle);
        f.queueItems.delete(QueueType.Vehicles);
        expect(f.at(434).development).toBe("miner");
        expect(f.at(600).development).toBe("miner");
        expect(f.at(800).development).toBeUndefined();
    });

    test("does not wait for a paused head and expires a blocked active head on a finite deadline", () => {
        const f = minerDevelopmentFixture();
        f.queueItems.set(QueueType.Vehicles, [{ rules: f.tank(0, 0, 0).rules, quantity: 1, creditsEach: 700, creditsSpent: 0 }]);
        f.queueStatus.set(QueueType.Vehicles, QueueStatus.OnHold);
        expect(f.at(0).development).toBeUndefined();
        f.queueStatus.set(QueueType.Vehicles, QueueStatus.Active);
        expect(f.at(24).development).toBe("miner");
        expect(f.at(500).development).toBeUndefined();
        f.queueStatus.set(QueueType.Vehicles, QueueStatus.Idle);
        f.queueItems.delete(QueueType.Vehicles);
        expect(f.at(530).development).toBeUndefined();
    });
    test("reacts to visible attackers, commits to recovery after lost armor, and waits for a clear window", () => {
        const f = fixture();
        f.factory.buildStatus = BuildStatus.BuildUp;
        expect(f.at(0).intent).toBe("opening");
        f.factory.buildStatus = BuildStatus.Ready;
        f.own.push(f.tank(6, 26, 24), f.tank(7, 32, 24), f.tank(8, 33, 24));
        expect(f.at(24).intent).toBe("develop");

        f.enemies.push(f.tank(10, 31, 24, "HTNK"), f.tank(11, 33, 24, "HTNK"));
        f.own.splice(5);
        const emergency = f.at(48);
        expect(emergency.intent).toBe("recover");
        expect(emergency.homeThreat?.ground).toBe(2);
        expect(emergency.homeThreat?.asset).toEqual(new Vector2(24, 24));
        expect(emergency.reserveCredits).toBe(700);
        expect(emergency.development).toBeUndefined();

        f.enemies.length = 0;
        expect(f.at(72).intent).toBe("defend");
        expect(f.at(210).intent).toBe("defend");
        expect(f.at(234).intent).toBe("develop");
    });

    test("keeps one funded development lane until its asset completes, then reassesses", () => {
        const f = fixture();
        f.own.push(f.tank(6, 25, 24), f.tank(7, 26, 24));
        expect(f.at(0).development).toBe("refinery");
        f.queueItems.set(QueueType.Structures, [{ rules: f.ref.rules }]);
        expect(f.at(24).development).toBe("refinery");
        f.queueItems.clear();
        f.own.push({ ...f.ref, id: 12, tile: { rx: 21, ry: 22 } }, { ...f.miner, id: 13 });
        expect(f.at(48).development).toBe("miner");
        f.queueItems.set(QueueType.Vehicles, [{ rules: f.miner.rules }]);
        f.player.credits = 50;
        expect(f.at(96).development).toBe("miner");
    });

    test("releases development that never gets a legal order instead of locking other projects", () => {
        const f = fixture();
        f.own.push(f.tank(6, 25, 24), f.tank(7, 26, 24));
        expect(f.at(0).development).toBe("refinery");
        expect(f.at(240).development).toBe("refinery");
        expect(f.at(360).development).toBeUndefined();
        expect(f.at(480).development).toBeUndefined();
        expect(f.at(720).development).toBe("refinery");
    });

    test("recognizes an approaching visible armored group before it reaches an exposed factory", () => {
        const f = fixture();
        f.factory.tile = { rx: 40, ry: 24 };
        f.enemies.push(f.tank(10, 69, 24, "HTNK"), f.tank(11, 72, 24, "HTNK"));
        expect(f.at(0).homeThreat).toBeUndefined();
        expect(f.at(24).homeThreat).toBeUndefined();
        f.enemies.forEach(enemy => { enemy.tile.rx -= 3; });
        const advance = f.at(48);
        expect(advance.intent).toBe("defend");
        expect(advance.homeThreat?.ground).toBe(2);
        expect(advance.homeThreat?.asset).toEqual(new Vector2(40, 24));
        expect(advance.homeThreat?.eta).toBe(160);
    });

    test("a distant stationary armored group does not keep production locked in defense", () => {
        const f = fixture();
        f.enemies.push(f.tank(10, 41, 24, "HTNK"), f.tank(11, 43, 24, "HTNK"));
        for (const tick of [0, 24, 240]) {
            const plan = f.at(tick);
            expect(plan.homeThreat).toBeUndefined();
            expect(plan.intent).toBe("develop");
        }
        f.enemies.forEach(enemy => { enemy.tile.rx -= 4; });
        expect(f.at(264).intent).toBe("defend");
    });

    test("forecasts only observed near-dock unloading and recurring oil", () => {
        const f = fixture();
        f.miner.harvestedOre = 20;
        f.miner.harvestedGems = 10;
        f.own.push({ ...f.ref, id: 20, name: "CAOILD", rules: { name: "CAOILD", produceCashAmount: 20, produceCashDelay: 100 } });
        expect(f.at(0).incomePerTick).toBeCloseTo(0.2);
        f.miner.harvestedOre = 0;
        f.miner.harvestedGems = 0;
        f.player.credits += 5900;
        expect(f.at(480).incomePerTick).toBeCloseTo(0.2 + 0.75 * 1000 / 480);
        f.miner.harvestedOre = 20;
        f.miner.tile.rx = 48;
        f.at(510);
        f.miner.harvestedOre = 0;
        expect(f.at(1410).incomePerTick).toBeCloseTo(0.2);
    });
});
