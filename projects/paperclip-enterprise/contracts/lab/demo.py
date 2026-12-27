"""运行 python3 -B demo.py。仅模拟本地数据流和回执丢失。"""
from pathlib import Path
from tempfile import TemporaryDirectory
from workflow import Lab, QUOTE, REQUEST, YES, org_file


def main():
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        lab = Lab(folder)
        try:
            lab.seed(org_file())
            print("01  导入模拟组织，T1 与 T2 分开")
            print("02 ", REQUEST)
            plan = lab.propose("sales", REQUEST, QUOTE)
            print("    结构化候选", plan["roles"])
            lab.confirm("sales", plan)
            for seat, person in plan["seats"].items():
                lab.consent(person, seat)
            print("03  已确认席位 → 本人或 Agent 所有人", plan["seats"])
            first = lab.claim("A", 0)
            lab.handoff("A", first, "B", 5)
            second = lab.claim("B", 6)
            lab.review("B", second, 8)
            print("04  A → B 租约批次", first["epoch"], "→", second["epoch"])
            price, cost = QUOTE["price"], QUOTE["cost"]
            print(f"    金额 {price:,} 元，成本 {cost:,} 元，毛利 {price-cost:,} 元，毛利率 {(price-cost)/price:.0%}")
            stamp = lab.freeze("sales", 9)
            print("05  冻结 Q-017 v3，快照摘要前 12 位", stamp[:12])
            try:
                lab.submit("sales", stamp, 10, lose_reply=True)
            except TimeoutError as e:
                print("06 ", e)
            oa_id = lab.submit("sales", stamp, 11)
            print("    复用 OA 单号", oa_id)
            lab.vote("fin", stamp, YES, "event1", 12)
            lab.vote("fin", stamp, YES, "event1", 13)
            print("07  财务重复回调后", lab.state()["phase"])
            lab.vote("lead", stamp, YES, "event2", 14)
            print("    销售负责人签批后", lab.state()["phase"])
            try:
                lab.register_quote("sales", stamp, QUOTE, 15, lose_reply=True)
            except TimeoutError as e:
                print("08 ", e)
            lab.close()
            lab = Lab(folder)
            receipt = lab.register_quote("sales", stamp, QUOTE, 2000)
            print("09  重连数据库，只查不再写，内部登记回执", receipt)
            print("10  审批单数、有效表决数、登记数", lab.oa.counts())
            print("本机模拟完成，无真实 OA 写入或外发。")
        finally:
            lab.close()


if __name__ == "__main__":
    main()
