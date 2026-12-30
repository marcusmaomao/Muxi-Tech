# 离线 FDE 盒子协作约定

- 与离线 FDE 盒子直接相关的后续功能、适配器、测试和交付文档，统一在 `marcusmaomao/Muxi-Tech` 的 `projects/fde-box/` 内开发。采用独立分支和 PR。新增独立子项目时，由仓库维护者确认其路径和构建范围。
- 工作流保存在 `.github/workflows/fde-box.yml`，只构建本项目。仓库现有本体平台与其工作流由各自维护者管理。
- 公开仓库、PR、构建日志和 Actions 产物只使用合成样本。真实输入、数据库、交付记录及凭据留在获准本地环境。
- 本机运行入口为 `python3 -m fdebox`。提交前在项目目录执行 `node --check fdebox/web/app.js`、`python3 build.py` 和 `python3 -m unittest discover -s tests -v`。交互变更应在实际浏览器验证。
- 规则和复核均以批次快照为准。增加客户系统写入、网络共享、真实资料送模型或审批授权，须先取得明确范围和验收条件。
