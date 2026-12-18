# 发布

当前发布流程以 [CONTRIBUTING.md](CONTRIBUTING.md) 的「发布」一节为准：

1. 按改动量升 `package.json` 的版本号，并在 `CHANGELOG.md` 顶部加一节；
2. 一个 `chore: release x.y.z` 提交，只带这两个文件；
3. 打 tag `vx.y.z` 并推送，`.github/workflows/publish.yml` 核对 tag 与版本号后通过 npm OIDC 发布；
4. 在 GitHub 上发 Release，说明直接贴 CHANGELOG 那一节。

本文件早先是 0.1.0 时期的上架草稿，里面的 `<owner>` 占位、新建仓库和手工上架 npm 的步骤已经过期，已删除。仓库现在已公开，发布只走上面的 tag 流程，不要手动 `npm publish`。
