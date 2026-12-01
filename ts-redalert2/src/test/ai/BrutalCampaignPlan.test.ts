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
    const queueItems = new Map<number, { rules: { name: string; harvester?: boolean; refinery?: boolean } }[]>();
    const yard = { id: 1, name: "GACNST", type: ObjectType.Building, tile: { rx: 24, ry: 24 },
        buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "GACNST", constructionYard: true } };
    const ref = { id: 2, name: "GAREFN", type: ObjectType.Building, tile: { rx: 24, ry: 20 },
        buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "GAREFN", refinery: true, cost: 2000 } };
    const factory = { id: 3, name: "GAWEAP", type: ObjectType.Building, tile: { rx: 27, ry: 26 },
        buildStatus: BuildStatus.Ready, hitPoints: 1000, rules: { name: "GAWEAP", weaponsFactory: true, cost: 2000 } };
    const miner = { id: 4, name: "CMIN", type: ObjectType.Vehicle, tile: { rx: 26, ry: 22 },
        zone: ZoneType.Ground, hitPoints: 1000, harvestedOre: 0, harvestedGems: 0,
        rules: { name: "CMIN", harvester: true, cost: 1400 } };
    const tank = (id: number, x: number, y: number, name = "MTNK") => ({
        id, name, type: ObjectType.Vehicle, tile: { rx: x, ry: y }, zone: ZoneType.Ground, hitPoints: 300,
        primaryWeapon: hit, rules: { name, type: ObjectType.Vehicle, isSelectableCombatant: true, speed: 7, primary: "105mm", cost: 700 },
    });
    const own: any[] = [yard, ref, factory, miner, tank(5, 27, 24)];
    const enemies: ReturnType<typeof tank>[] = [];
    const ore = Array.from({ length: 20 }, (_, i) => ({ tile: { rx: 21 + i % 5, ry: 18 + Math.floor(i / 5) }, ore: 8, gems: 0 }));
    let tick = 0;
    const context = {
        game: {
            getCurrentTick: () => tick,
            getPlayerData: () => player,
            getVisibleUnits: (_name: string, owner: string, filter = (_rules: any) => true) =>
                (owner === "self" ? own : enemies).filter(unit => filter(unit.rules)).map(unit => unit.id),
            getUnitData: (id: number) => [...own, ...enemies].find(unit => unit.id === id),
            mapApi: { getAllTilesResourceData: () => ore, isVisibleTile: () => true },
        },
        player: { name: player.name, production: {
            getAvailableObjects: () => [ref.rules, factory.rules, miner.rules, tank(0, 0, 0).rules],
            getQueueData: (type: QueueType) => {
                const items = queueItems.get(type) ?? [];
                return { status: items.length ? QueueStatus.Active : QueueStatus.Idle, items };
            },
        } },
    } as unknown as SupabotContext;
    return { player, own, enemies, ref, factory, miner, tank, queueItems, at: (n: number) => {
        tick = n;
        return planner.update(context);
    } };
}

describe("a shared Brutal campaign plan", () => {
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
