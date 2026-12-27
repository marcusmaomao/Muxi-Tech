"""FR01–03 离线预检。只读 CSV，输出候选任职，永不写入业务系统。"""
import argparse
import csv
import json
from datetime import date
from pathlib import Path

FILES = {
    "org_unit": "parent_id name status",
    "person": "issuer subject display_name primary_unit_id status",
    "assignment": "person_id unit_id role_code valid_from valid_to is_primary",
}


def load(folder):
    result = {}
    for name, fields in FILES.items():
        with (folder / (name + ".csv")).open(encoding="utf-8-sig", newline="") as f:
            reader = csv.DictReader(f)
            expected = ["tenant_id", "source", "external_id"] + fields.split()
            if reader.fieldnames != expected:
                raise ValueError(name + ".csv 表头不符")
            result[name] = list(reader)
    return result


def validate(data, day):
    """一个批次只接收同一租户和来源。结构错误整批不生成候选。"""
    scope = set()
    tables = {}
    for table in FILES:
        rows = tables[table] = {}
        if not data[table]:
            raise ValueError(table + ".csv 空批次须人工复核")
        for line, row in enumerate(data[table], 2):
            pos = f"{table}.csv 第 {line} 行"
            if None in row or None in row.values():
                raise ValueError(pos + " 列数错误")
            if any(v != v.strip() or (not v and k not in ("parent_id", "valid_to"))
                   for k, v in row.items()):
                raise ValueError(pos + " 缺少必填字段或含首尾空格")
            scope.add((row["tenant_id"], row["source"]))
            key = row["external_id"]
            if key in rows:
                raise ValueError(pos + " 重复 ID " + key)
            if table != "assignment" and row["status"] not in ("active", "disabled"):
                raise ValueError(pos + " 状态错误")
            rows[key] = (row, pos)
    if len(scope) != 1:
        raise ValueError("混合租户或来源")
    org, people, jobs = (tables[t] for t in FILES)
    available = {}
    for unit, (_, pos) in org.items():
        node, path, ok = unit, set(), True
        while node:
            if node in path:
                raise ValueError(pos + " 部门循环 " + node)
            if node not in org:
                raise ValueError(pos + " 缺父部门 " + node)
            path.add(node)
            current = org[node][0]
            ok = ok and current["status"] == "active"
            node = current["parent_id"]
        available[unit] = ok
    identities = set()
    disabled = []
    for uid, (person, pos) in people.items():
        account = (person["issuer"], person["subject"])
        if account in identities:
            raise ValueError(pos + " 重复登录身份")
        identities.add(account)
        if person["primary_unit_id"] not in org:
            raise ValueError(pos + " 主部门不存在")
        if person["status"] == "disabled":
            disabled.append(uid)
    candidates, inactive, primary = [], [], set()
    for jid, (job, pos) in jobs.items():
        uid, unit = job["person_id"], job["unit_id"]
        if uid not in people or unit not in org:
            raise ValueError(pos + " 任职关联对象不存在")
        person = people[uid][0]
        try:
            start = date.fromisoformat(job["valid_from"])
            end = date.fromisoformat(job["valid_to"]) if job["valid_to"] else date.max
        except ValueError as exc:
            raise ValueError(pos + " 日期错误") from exc
        if start > end:
            raise ValueError(pos + " 任期反转")
        if job["is_primary"] not in ("0", "1"):
            raise ValueError(pos + " 主岗标记应为 0 或 1")
        if not (start <= day <= end and person["status"] == "active"
                and available[unit] and available[person["primary_unit_id"]]):
            inactive.append(jid)
            continue
        if job["is_primary"] == "1":
            if uid in primary or person["primary_unit_id"] != unit:
                raise ValueError(pos + " 有效主岗冲突")
            primary.add(uid)
        # 每行只产生一个候选，角色不做并集。调用方仍须验证项目和实际岗位。
        candidates.append({"任职":jid, "人员":uid, "部门":unit, "岗位":job["role_code"]})
    tenant, source = next(iter(scope))
    return {"租户":tenant, "来源":source, "基准日":str(day), "仅预览":True,
            "单选任职候选":candidates, "不投影任职":inactive, "禁用人员":disabled}


def choose(preview, user_id, assignment_id):
    matches = [j for j in preview["单选任职候选"]
               if j["人员"] == user_id and j["任职"] == assignment_id]
    if len(matches) != 1:
        raise ValueError("请为本人指定唯一有效任职")
    return matches[0]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--date", type=date.fromisoformat, required=True, help="预检日期 YYYY-MM-DD")
    parser.add_argument("--folder", type=Path, default=Path(__file__).parent)
    args = parser.parse_args()
    try:
        print(json.dumps(validate(load(args.folder), args.date), ensure_ascii=False, indent=2))
    except (ValueError, OSError, csv.Error) as err:
        parser.error(str(err))
