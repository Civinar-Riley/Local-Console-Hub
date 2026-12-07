---
title: "write_atomically 落盘没有 fsync，掉电时 config.yaml 可能留下空/截断文件"
labels: bug, 低危, rust, config, 持久化
---

## 问题

`config/save.rs:584-609`（`write_atomically`）的流程是
`std::fs::write(临时文件)` → `std::fs::rename(临时文件, 目标)`，**没有
`File::sync_all()`**。

Windows 上 NTFS 的元数据日志能保证 rename 原子生效（掉电后要么旧文件要么
新文件名存在），但**不保证新文件的数据已落盘**——崩溃/掉电后可能得到一个
存在但内容为空或半截的 `config.yaml`。配置文件承载全部受管会话定义，
损坏意味着用户丢失全部启动入口。

代码注释承诺 "a failure anywhere leaves the original exactly as it was"——
这条只对**进程内失败**成立（原文件从不以写方式打开），不覆盖掉电场景。

## 复现步骤

无法在进程内复现（需要断电/强制断电测试）。数据落盘语义审查可确认：
write 与 rename 之间没有 flush barrier。

## 期望行为

rename 前先请求系统同步临时文件内容，再替换目标文件，降低内容仍在缓存时
掉电导致配置损坏的风险。

## 修复建议

```rust
let file = std::fs::File::create(&temp).map_err(SaveError::Io)?;
{
    let mut writer = std::io::BufWriter::new(&file);
    writer.write_all(contents.as_bytes()).map_err(SaveError::Io)?;
    writer.flush().map_err(SaveError::Io)?;
}
file.sync_all().map_err(SaveError::Io)?;
drop(file);
// 原有的 rename 与失败清理逻辑不变
```

可选加固：rename 后对目录句柄做一次 `sync_all`（Windows 上对目录调用
有限制，可省略——NTFS 元数据日志已保证 rename 本身的原子性）。

## 相关代码

- `config/save.rs:584-609`（`write_atomically`）
- 调用方：配置追加、会话移除等所有持久化写入
