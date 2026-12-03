//! Small, deliberately conservative recognizers, not a shell interpreter.
//! Reads share the old scan's worst-case byte budget; nothing is executed.
use super::{explicit_port_from_words, MAX_CANDIDATES, MAX_DEPTH};
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_FILE_BYTES: usize = 65_536;
const MAX_TOTAL_BYTES: usize = MAX_CANDIDATES * (MAX_FILE_BYTES + 1);
const MAX_READ_FILES: usize = MAX_CANDIDATES * 2;
pub(super) const MAX_DOCUMENTS: usize = 8;
const MAX_NOTES: usize = 12;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateAnalysis {
    pub categories: Vec<String>,
    pub summary: String,
    pub evidence: Vec<String>,
    pub conditions: Vec<String>,
    pub limitations: Vec<String>,
    pub managed_recommended: bool,
    pub window_recommended: bool,
    pub managed_reason: String,
    pub window_reason: String,
}

pub(super) fn is_document(path: &Path) -> bool {
    let stem = path
        .file_stem()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase();
    let extension = extension(path);
    matches!(extension.as_str(), "md" | "txt" | "rst")
        && (matches!(
            stem.as_str(),
            "readme" | "usage" | "running" | "使用说明" | "启动说明"
        ) || stem.starts_with("readme."))
}

pub(super) struct Analyzer {
    root: PathBuf,
    documents: Vec<PathBuf>,
    candidate_paths: Vec<PathBuf>,
    cache: BTreeMap<PathBuf, Result<String, String>>,
    bytes_left: usize,
}

impl Analyzer {
    pub(super) fn new(root: &Path, mut documents: Vec<PathBuf>, candidates: &[PathBuf]) -> Self {
        documents.sort();
        documents.truncate(MAX_DOCUMENTS);
        Self {
            root: root.to_path_buf(),
            documents,
            candidate_paths: candidates
                .iter()
                .map(|candidate| {
                    candidate
                        .canonicalize()
                        .unwrap_or_else(|_| candidate.to_path_buf())
                })
                .collect(),
            cache: BTreeMap::new(),
            bytes_left: MAX_TOTAL_BYTES,
        }
    }

    fn read(&mut self, path: &Path) -> Result<String, String> {
        if let Some(cached) = self.cache.get(path) {
            return cached.clone();
        }
        if self.cache.len() >= MAX_READ_FILES || self.bytes_left == 0 {
            return Err("已达到本次静态读取总限额；未读内容不能作为推荐依据。".into());
        }
        let result = (|| {
            let resolved = path
                .canonicalize()
                .map_err(|_| "相关文件无法读取。".to_string())?;
            if !resolved.starts_with(&self.root) || !resolved.is_file() {
                return Err("相关文件不在所选目录的普通文件范围内，未读取。".into());
            }
            let mut bytes = Vec::new();
            let allowance = self.bytes_left.min(MAX_FILE_BYTES + 1);
            let result = fs::File::open(&resolved)
                .and_then(|file| file.take(allowance as u64).read_to_end(&mut bytes));
            self.bytes_left -= bytes.len();
            result.map_err(|_| "相关文件无法完整读取。".to_string())?;
            if bytes.len() > MAX_FILE_BYTES
                || (allowance <= MAX_FILE_BYTES && bytes.len() == allowance)
            {
                return Err("脚本或文档超过单文件 64 KiB 或本次读取限额，未使用截断内容。".into());
            }
            String::from_utf8(bytes)
                .map(|text| text.trim_start_matches('\u{feff}').to_string())
                .map_err(|_| "文件不是可读 UTF-8 文本，尚未分析其用途。".into())
        })();
        self.cache.insert(path.to_path_buf(), result.clone());
        result
    }

    pub(super) fn analyze(&mut self, path: &Path) -> (CandidateAnalysis, Option<u16>) {
        let mut facts = Facts::default();
        if is_script(path) {
            self.script(path, 0, &mut Vec::new(), &mut facts);
        } else {
            facts.incomplete = true;
            note(
                &mut facts.limitations,
                "未分析可执行文件内部行为；文件类型或文件名不能确认它是日常服务入口。".into(),
            );
        }
        self.documentation(path, &mut facts);
        facts.finish()
    }

    fn script(&mut self, path: &Path, depth: usize, stack: &mut Vec<PathBuf>, facts: &mut Facts) {
        let path = match path.canonicalize() {
            Ok(path) => path,
            Err(_) => {
                facts.unsupported("同目录调用的文件不存在或无法读取，调用行为未确认。");
                return;
            }
        };
        if stack.contains(&path) {
            facts.unsupported("发现循环脚本调用，已停止沿调用链读取。");
            return;
        }
        if depth > MAX_DEPTH {
            facts.unsupported("同目录调用超过两层读取深度，后续行为未确认。");
            return;
        }
        let text = match self.read(&path) {
            Ok(text) => text,
            Err(reason) => {
                facts.unsupported(&reason);
                return;
            }
        };
        stack.push(path.clone());
        let powershell = extension(&path) == "ps1";
        let mut variables = BTreeMap::new();
        let mut block_comment = false;
        let mut continued = String::new();
        for (index, raw) in text.lines().enumerate() {
            let line = strip_comments(raw, powershell, &mut block_comment);
            let line = line.trim().trim_start_matches('@').trim();
            if line.is_empty() {
                continue;
            }
            // A CMD label consumes the physical line, including any '&' text.
            if !powershell && continued.is_empty() && line.starts_with(':') {
                continue;
            }
            let continuation = if powershell { '`' } else { '^' };
            continued.push_str(line.trim_end_matches(continuation));
            if line.ends_with(continuation) {
                continued.push(' ');
                continue;
            }
            let source = format!(
                "{}:{}",
                path.strip_prefix(&self.root).unwrap_or(&path).display(),
                index + 1
            );
            if powershell && continued.trim_end().ends_with('&') {
                facts.category("background", &source, &continued);
                facts
                    .unsupported("PowerShell 命令以后台作业方式启动，当前未接续其独立作业和输出。");
            }
            let exited = self.commands(
                &path,
                &source,
                &continued,
                powershell,
                &mut variables,
                depth,
                stack,
                facts,
                0,
            );
            continued.clear();
            if exited {
                break;
            }
        }
        if !continued.is_empty() || block_comment {
            facts.unsupported("文件结束时仍有续行或未闭合注释，不能确认完整执行流程。");
        }
        stack.pop();
    }

    /// Return true only to stop this script/inline shell, not its caller.
    #[allow(clippy::too_many_arguments)]
    fn commands(
        &mut self,
        path: &Path,
        source: &str,
        line: &str,
        powershell: bool,
        variables: &mut BTreeMap<String, String>,
        depth: usize,
        stack: &mut Vec<PathBuf>,
        facts: &mut Facts,
        wrappers: usize,
    ) -> bool {
        if wrappers > 4 {
            facts.unsupported("命令包装超过四层，未继续推断内部执行流程。");
            return false;
        }
        let line = line.trim().trim_start_matches('@').trim();
        if !powershell && line.starts_with(':') {
            return false;
        }
        let segments = split_commands(line, powershell);
        if conditional_chain(line, powershell) {
            facts.conditional(source, line);
        }
        if !powershell && (cmd_group(line) || (segments.len() > 1 && line.contains('%'))) {
            facts.conditional(
                source,
                "CMD 括号块或同一行多条命令中的变量可能提前展开，未按逐句赋值推断实际值",
            );
        }
        for segment in segments {
            let segment = segment.trim().trim_start_matches('@').trim();
            let tokens = command_words(segment, powershell);
            if tokens
                .first()
                .is_some_and(|token| !token.quoted && program(&token.value) == "exit")
            {
                return true;
            }
            let transfers_control = !powershell
                && tokens.first().is_some_and(|token| {
                    let (target, unresolved) = expand(&token.value, variables);
                    !unresolved
                        && matches!(extension(Path::new(&target)).as_str(), "bat" | "cmd")
                        && local_script(path, &target).is_some()
                });
            self.command(
                path, source, segment, powershell, variables, depth, stack, facts, wrappers,
            );
            if transfers_control {
                return true;
            }
        }
        false
    }

    #[allow(clippy::too_many_arguments)]
    fn command(
        &mut self,
        path: &Path,
        source: &str,
        original: &str,
        powershell: bool,
        variables: &mut BTreeMap<String, String>,
        depth: usize,
        stack: &mut Vec<PathBuf>,
        facts: &mut Facts,
        wrappers: usize,
    ) {
        let original = original.trim().trim_start_matches('@').trim();
        if original.is_empty() {
            return;
        }
        let tokens = command_words(original, powershell);
        let mut words: Vec<_> = tokens.iter().map(|token| token.value.clone()).collect();
        if words.is_empty() {
            return;
        }
        let first = program(&words[0]);
        // Text printed to the terminal is not a command, nor is a comment.
        if matches!(
            first.as_str(),
            "rem" | "::" | "echo" | "write-host" | "write-output" | "write-warning"
        ) || original.starts_with("::")
            || first.starts_with("echo.")
            || first.starts_with(':')
        {
            return;
        }
        if matches!(
            first.as_str(),
            "if" | "else"
                | "elseif"
                | "for"
                | "foreach"
                | "while"
                | "switch"
                | "goto"
                | "function"
                | "param"
                | "try"
                | "catch"
        ) || original.contains("$ (")
        {
            facts.conditional(source, original);
            // Preserve possible behavior inside a simple one-line branch, without
            // choosing a branch or treating the nested command as unconditional.
            if let Some(index) = words
                .iter()
                .position(|word| recognized_program(&program(word)))
            {
                self.commands(
                    path,
                    source,
                    &original[tokens[index].start..],
                    powershell,
                    variables,
                    depth,
                    stack,
                    facts,
                    wrappers + 1,
                );
            }
            return;
        }
        let first = program(&words[0]);
        if first == "set" || (powershell && original.starts_with('$') && original.contains('=')) {
            let assignment = if first == "set" {
                original.get(3..).unwrap_or("").trim().trim_matches('"')
            } else {
                original
            };
            if assignment.starts_with("/p ") || assignment.starts_with("/a ") {
                facts.conditional(source, "存在交互输入或算术赋值，未计算环境变量的实际值");
                return;
            }
            if let Some((name, value)) = assignment.split_once('=') {
                let value = value.trim();
                let quoted = (value.starts_with('"') && value.ends_with('"'))
                    || (value.starts_with('\'') && value.ends_with('\''));
                if powershell
                    && !quoted
                    && !value.starts_with('$')
                    && !value.chars().all(|character| character.is_ascii_digit())
                {
                    facts.conditional(source, "变量赋值包含表达式或命令，未将其当作已知字面值");
                    return;
                }
                let value = if powershell {
                    value.trim_matches(['\'', '"'])
                } else {
                    value
                };
                let (value, _) = expand(value, variables);
                variables.insert(name.trim().to_ascii_lowercase(), value);
            } else if first == "set" {
                facts.unsupported("存在交互输入或未识别的环境变量赋值，后续行为需确认。");
            }
            return;
        }
        if !powershell && matches!(first.as_str(), "setlocal" | "endlocal") {
            facts.conditional(
                source,
                "CMD setlocal/endlocal 会改变变量作用域；未模拟作用域恢复和延迟展开",
            );
            if first == "endlocal" {
                variables.clear();
            }
            return;
        }
        if matches!(
            first.as_str(),
            "title" | "chcp" | "cls" | "pause" | "timeout" | "popd"
        ) || matches!(original, "(" | ")" | "{" | "}")
        {
            return;
        }
        if matches!(first.as_str(), "cd" | "chdir" | "pushd" | "set-location") {
            let destination = words.last().map(String::as_str).unwrap_or("");
            if !matches!(
                destination.to_ascii_lowercase().as_str(),
                "%~dp0" | "$psscriptroot" | "." | "%~dp0\\" | "%~dp0/"
            ) {
                facts.unsupported("脚本会切换工作目录；未推断新目录中的相对调用或运行结果。");
            }
            return;
        }
        if original
            .chars()
            .filter(|character| *character == '"')
            .count()
            % 2
            != 0
            || (powershell
                && original
                    .chars()
                    .filter(|character| *character == '\'')
                    .count()
                    % 2
                    != 0)
        {
            facts.unsupported("命令含未配对引号，未确认实际参数边界。");
        }
        // CMD expands text before argument splitting; an unquoted %ARGS% may
        // introduce several arguments. PowerShell string variables stay one token.
        let (expanded, unresolved) = if powershell {
            let unresolved = words.iter().any(|word| expand(word, variables).1);
            words = words.iter().map(|word| expand(word, variables).0).collect();
            (original.to_string(), unresolved)
        } else {
            let (expanded, unresolved) = expand(original, variables);
            words = command_words(&expanded, false)
                .into_iter()
                .map(|token| token.value)
                .collect();
            (expanded, unresolved)
        };
        if unresolved {
            facts.conditional(source, "命令包含无法静态确定的环境变量或脚本参数");
        }
        if words.is_empty() {
            facts.unsupported("变量展开后没有明确的调用目标。");
            return;
        }
        let tokens = command_words(&expanded, powershell);
        let first = program(&words[0]);
        let lower: Vec<_> = words.iter().map(|word| word.to_ascii_lowercase()).collect();
        if log_viewer(&first, &lower) {
            facts.category("log_viewer", source, original);
            return;
        }
        if maintenance(&first, &lower) {
            facts.category("maintenance", source, original);
            return;
        }
        if matches!(
            first.as_str(),
            "start-service" | "register-scheduledtask" | "start-job" | "start-threadjob"
        ) {
            facts.category("background", source, original);
            facts.unsupported(
                "服务管理器、计划任务或独立作业的服务归属和输出接续尚未确认，当前不能自动接管。",
            );
            return;
        }
        let mut target = 0;
        let mut mode = "foreground";
        match first.as_str() {
            "call" => target = 1,
            "cmd" => {
                let Some(index) = lower
                    .iter()
                    .position(|word| matches!(word.as_str(), "/c" | "/k"))
                else {
                    facts.unsupported("未识别命令解释器的调用参数。");
                    return;
                };
                let Some(token) = tokens.get(index + 1) else {
                    facts.unsupported("包装命令缺少可确认的调用目标。");
                    return;
                };
                let inline = expanded[token.start..].trim();
                let inline = if token.quoted && index + 2 == tokens.len() {
                    // One quoted /c argument is a command line, not one program.
                    token.value.as_str()
                } else {
                    inline
                };
                note(&mut facts.evidence, excerpt(source, original));
                let mut nested_variables = variables.clone();
                self.commands(
                    path,
                    source,
                    inline,
                    false,
                    &mut nested_variables,
                    depth,
                    stack,
                    facts,
                    wrappers + 1,
                );
                return;
            }
            "pwsh" | "powershell" => {
                if let Some(index) = lower
                    .iter()
                    .position(|word| matches!(word.as_str(), "-file" | "-f"))
                {
                    target = index + 1;
                } else if let Some(index) = lower
                    .iter()
                    .position(|word| matches!(word.as_str(), "-command" | "-c"))
                {
                    let inline = words[index + 1..].join(" ");
                    let nested: Vec<_> = command_words(&inline, true)
                        .into_iter()
                        .map(|token| token.value.to_ascii_lowercase())
                        .collect();
                    let inner = nested.first().map(|word| program(word)).unwrap_or_default();
                    if log_viewer(&inner, &nested) {
                        facts.category("log_viewer", source, original);
                    } else if maintenance(&inner, &nested) {
                        facts.category("maintenance", source, original);
                    } else {
                        facts.unsupported(
                            "PowerShell 内联命令超出已识别的日志查看或维护语句；未作完整语言解析。",
                        );
                    }
                    return;
                } else {
                    facts.unsupported(
                        "PowerShell 内联命令未作语言解析；请确认其中的启动与查看行为。",
                    );
                    return;
                }
            }
            "start" => {
                mode = "window";
                target = 1;
                let mut title = false;
                while let Some(token) = tokens.get(target) {
                    // START accepts its title before or after switches. A quoted
                    // argument after the program remains an ordinary argument.
                    if token.quoted && !title {
                        title = true;
                        target += 1;
                    } else if !token.quoted && token.value.starts_with('/') {
                        match lower[target].as_str() {
                            "/b" => mode = "background",
                            "/d" | "/node" | "/affinity" => {
                                if target + 1 >= words.len() {
                                    facts.unsupported("START 选项缺少参数，无法确认实际调用目标。");
                                    return;
                                }
                                if lower[target] == "/d" {
                                    facts.unsupported(
                                        "START 指定了其他工作目录，未确认其中的相对调用。",
                                    );
                                }
                                target += 1;
                            }
                            "/wait" | "/i" | "/min" | "/max" | "/separate" | "/shared" | "/low"
                            | "/normal" | "/high" | "/realtime" | "/abovenormal"
                            | "/belownormal" => {}
                            _ => {
                                facts.unsupported("START 包含未识别选项，未推断实际调用目标。");
                                return;
                            }
                        }
                        target += 1;
                    } else {
                        break;
                    }
                }
            }
            "start-process" => {
                let wait = lower.iter().any(|word| word == "-wait");
                let no_window = lower.iter().any(|word| word == "-nonewwindow");
                let hidden = lower
                    .windows(2)
                    .any(|pair| pair[0] == "-windowstyle" && pair[1] == "hidden");
                mode = if hidden || (no_window && !wait) {
                    "background"
                } else if no_window {
                    "foreground"
                } else {
                    "window"
                };
                target = lower
                    .iter()
                    .position(|word| word == "-filepath")
                    .map_or(1, |index| index + 1);
            }
            "pythonw" | "javaw" => mode = "background",
            _ => {}
        }
        if matches!(first.as_str(), "call" | "cmd" | "pwsh" | "powershell") && target >= words.len()
        {
            facts.unsupported("包装命令缺少可确认的调用目标。");
            return;
        }
        let Some(token) = words.get(target) else {
            facts.unsupported("未确认另起进程命令的实际目标。");
            return;
        };
        let target_program = program(token);
        let target_words = if first == "start-process" {
            let mut nested = vec![lower[target].clone()];
            if let Some(index) = lower.iter().position(|word| word == "-argumentlist") {
                if let Some(arguments) = words.get(index + 1) {
                    // Start-Process deliberately joins ArgumentList into a native
                    // command line. Ordinary START/CALL arguments are not re-split.
                    nested.extend(
                        command_words(arguments, false)
                            .into_iter()
                            .map(|token| token.value.to_ascii_lowercase()),
                    );
                    if arguments.contains(',') {
                        facts.unsupported("Start-Process 的 ArgumentList 包含数组或逗号，未确认实际参数拼接结果。");
                    }
                } else {
                    facts.unsupported("Start-Process 缺少 ArgumentList 的实际参数。");
                }
            }
            nested
        } else {
            lower[target..].to_vec()
        };
        if log_viewer(&target_program, &target_words) {
            facts.category("log_viewer", source, original);
            return;
        }
        if maintenance(&target_program, &target_words) {
            facts.category("maintenance", source, original);
            return;
        }
        network_and_variant(&target_words, source, original, facts);
        let local = local_script(path, token);
        if let Some(child) = local {
            note(
                &mut facts.evidence,
                excerpt(
                    source,
                    &format!(
                        "同目录调用 {}，保留原入口及初始化",
                        child.file_name().unwrap_or_default().to_string_lossy()
                    ),
                ),
            );
            // Child variables are not assumed to be independent of the wrapper.
            // The wrapper environment is intentionally not simulated.
            if !variables.is_empty() {
                note(
                    &mut facts.limitations,
                    "包装脚本设置了变量；未把包装环境当作被调用脚本已知的运行环境。".into(),
                );
            }
            if mode != "foreground" {
                facts.category(mode, source, original);
            }
            self.script(&child, depth + 1, stack, facts);
            if !powershell && first == "call" {
                // CALL shares CMD's environment; child assignments may have
                // changed every value the caller knew before the call.
                variables.clear();
            }
            return;
        }
        if is_script(Path::new(token)) {
            facts.unsupported("脚本调用不属于可确认的同目录静态路径，未沿调用读取。");
            return;
        }
        // An arbitrary EXE cannot be inferred to be a server just because a
        // script mentions it. Its foreground/window behavior is still evidence.
        if runtime(&target_program, &target_words) || token.to_ascii_lowercase().ends_with(".exe") {
            if target_program == "pythonw" || target_program == "javaw" {
                mode = "background";
            }
            facts.category(mode, source, original);
            facts
                .launches
                .insert(format!("{}:{original}", path.display()));
            if token.to_ascii_lowercase().ends_with(".exe")
                && !runtime(&target_program, &target_words)
            {
                facts.incomplete = true;
                note(
                    &mut facts.limitations,
                    "确认了程序调用方式，但未确认被调用 EXE 的用途、子进程和输出来源。".into(),
                );
            }
            let port = explicit_port_from_words(target_words.iter().map(String::as_str));
            if !unresolved {
                facts.ports.extend(port);
            }
            if port.is_some()
                || target_words.windows(2).any(|pair| {
                    pair[0] == "-m"
                        && matches!(
                            pair[1].as_str(),
                            "http.server" | "uvicorn" | "gunicorn" | "flask"
                        )
                })
            {
                facts.purpose_confirmed = true;
            }
        } else {
            facts.unsupported(&format!(
                "未识别命令 `{}` 的运行效果；不据此推断日常启动用途。",
                words[0]
            ));
        }
    }

    fn documentation(&mut self, candidate: &Path, facts: &mut Facts) {
        let candidate = candidate
            .canonicalize()
            .unwrap_or_else(|_| candidate.to_path_buf());
        for document in self.documents.clone() {
            if document.parent() != candidate.parent()
                && document.parent() != Some(self.root.as_path())
            {
                continue;
            }
            let text = match self.read(&document) {
                Ok(text) => text,
                Err(reason) => {
                    note(&mut facts.limitations, format!("本地说明：{reason}"));
                    continue;
                }
            };
            let mut comment = false;
            for (index, raw) in text.lines().enumerate() {
                let line = strip_html_comments(raw, &mut comment);
                let lower = line.to_ascii_lowercase().replace('\\', "/");
                let Some(directory) = document.parent() else {
                    continue;
                };
                // References are relative to this document, not basename matches.
                // Keep same-named root/subdirectory candidates distinct.
                let named: Vec<_> = self
                    .candidate_paths
                    .iter()
                    .filter(|path| {
                        path.strip_prefix(directory).ok().is_some_and(|relative| {
                            mentions(
                                &lower,
                                &relative
                                    .to_string_lossy()
                                    .replace('\\', "/")
                                    .to_ascii_lowercase(),
                            )
                        })
                    })
                    .collect();
                if named.len() != 1 || named[0] != &candidate {
                    continue;
                }
                let source = format!(
                    "{}:{}（本地使用说明）",
                    document
                        .strip_prefix(&self.root)
                        .unwrap_or(&document)
                        .display(),
                    index + 1
                );
                note(&mut facts.evidence, excerpt(&source, &line));
                if [
                    "需要",
                    "如果",
                    "仅当",
                    "depends on",
                    "requires ",
                    "only if",
                    "unless ",
                ]
                .iter()
                .any(|term| lower.contains(term))
                    || lower
                        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                        .any(|word| matches!(word, "if" | "when" | "unless"))
                {
                    facts.conditional(&source, &line);
                }
                // Negated/comparative prose needs language understanding. Keep
                // it as evidence but do not turn it into a positive assertion.
                if [
                    "不",
                    "非",
                    "勿",
                    "禁用",
                    "not ",
                    "never ",
                    "without ",
                    "instead",
                    "rather than",
                    " no ",
                ]
                .iter()
                .any(|term| lower.contains(term))
                {
                    continue;
                }
                for (category, phrases) in [
                    (
                        "foreground",
                        &[
                            "前台运行",
                            "前台启动",
                            "runs in the foreground",
                            "foreground server",
                        ][..],
                    ),
                    (
                        "background",
                        &[
                            "后台启动",
                            "后台运行",
                            "静默启动",
                            "runs in the background",
                            "background service",
                        ][..],
                    ),
                    (
                        "window",
                        &[
                            "独立窗口",
                            "独立控制台",
                            "opens a new window",
                            "separate console",
                        ][..],
                    ),
                    (
                        "bundle",
                        &["整套组件", "同时启动", "starts all components"][..],
                    ),
                    (
                        "network",
                        &[
                            "局域网",
                            "共享模式",
                            "lan access",
                            "public access",
                            "network sharing",
                        ][..],
                    ),
                    (
                        "variant",
                        &[
                            "cpu 模式",
                            "gpu 模式",
                            "cpu-only",
                            "gpu mode",
                            "--cpu",
                            "--device",
                        ][..],
                    ),
                    (
                        "log_viewer",
                        &["日志查看", "查看日志", "log viewer", "view logs"][..],
                    ),
                    (
                        "maintenance",
                        &[
                            "卸载",
                            "安装依赖",
                            "更新依赖",
                            "重启服务",
                            "防火墙",
                            "uninstall",
                            "maintenance",
                            "install dependencies",
                        ][..],
                    ),
                ] {
                    if phrases.iter().any(|phrase| lower.contains(phrase)) {
                        facts.category(category, &source, &line);
                        if matches!(category, "foreground" | "window") {
                            facts.purpose_confirmed = true;
                        }
                    }
                }
            }
        }
    }
}

#[derive(Default)]
struct Facts {
    categories: BTreeSet<String>,
    evidence: Vec<String>,
    conditions: Vec<String>,
    limitations: Vec<String>,
    launches: BTreeSet<String>,
    ports: BTreeSet<u16>,
    incomplete: bool,
    conditional: bool,
    purpose_confirmed: bool,
}

impl Facts {
    fn category(&mut self, category: &str, source: &str, command: &str) {
        self.categories.insert(category.into());
        note(&mut self.evidence, excerpt(source, command));
    }
    fn unsupported(&mut self, reason: &str) {
        self.incomplete = true;
        note(&mut self.limitations, reason.into());
    }
    fn conditional(&mut self, source: &str, condition: &str) {
        self.conditional = true;
        note(&mut self.conditions, excerpt(source, condition));
    }
    fn finish(mut self) -> (CandidateAnalysis, Option<u16>) {
        if self.launches.len() > 1 {
            self.categories.insert("bundle".into());
        }
        if !self.purpose_confirmed
            && (self.categories.contains("foreground") || self.categories.contains("window"))
        {
            self.unsupported("只确认了解释器或程序的调用方式，缺少明确服务参数或本地使用说明，不能确认是日常服务而非辅助任务。");
        }
        if self.launches.is_empty()
            && (self.categories.contains("foreground") || self.categories.contains("window"))
        {
            self.unsupported(
                "本地说明或包装命令尚未对应到可确认的实际运行命令，不能仅凭说明推荐。",
            );
        }
        if self.categories.is_empty() || self.incomplete {
            self.categories.insert("unknown".into());
        }
        let has = |category: &str| self.categories.contains(category);
        let blocked = has("unknown")
            || has("background")
            || has("network")
            || has("maintenance")
            || has("log_viewer")
            || self.conditional;
        let managed = !blocked && has("foreground") && !has("window") && !has("bundle");
        let window = !blocked && has("window");
        let reason = if has("maintenance") {
            "证据包含安装、更新、卸载或其他维护操作，不作为日常启动推荐。"
        } else if has("log_viewer") {
            "证据包含日志查看命令；查看进程不能代表服务存活，不作为服务入口推荐。"
        } else if has("network") {
            "命令或本地说明涉及向非本机开放监听或共享，需用户明确选择，不默认推荐。"
        } else if has("background") {
            "入口涉及后台或无窗口运行；当前未提供通用后台交接和日志接续，不默认推荐。"
        } else if self.conditional {
            "存在条件分支、未确认变量或使用前提，无法确认本次实际行为，不默认推荐。"
        } else if has("unknown") {
            "用途或执行流程尚未确认，证据不足，不因候选数量或文件名默认推荐。"
        } else {
            ""
        };
        let managed_reason = if managed {
            "已识别当前终端内直接等待的运行命令，且未发现需另开窗口或后台交接的已识别行为，适合先在 Hub 内查看输出；实际持续运行和输出仍待启动确认。".into()
        } else if !reason.is_empty() {
            reason.into()
        } else if has("window") {
            "命令明确另开应用窗口，原窗口输出不会自动进入 Hub，不能据此推荐 Hub 内管理并查看输出。"
                .into()
        } else {
            "入口包含多个组件，尚未确认各组件存活与输出归属，不默认推荐 Hub 管理。".into()
        };
        let window_reason = if window {
            "已识别显式另开窗口的调用，符合保留原有窗口的目标；Hub 不会自动搬入其输出，停止与跟踪仍受现有 Job 归属和生命周期设置限制。".into()
        } else if !reason.is_empty() {
            reason.into()
        } else {
            "未取得明确另开原有窗口的内容依据；前台命令适合 Hub 内输出不等于独立窗口也应默认推荐。"
                .into()
        };
        if has("window") {
            note(&mut self.limitations, "独立窗口的输出不会自动进入 Hub；窗口模式默认独立生命周期，只有明确配置 managed 且归属可确认时才可管理启停。".into());
        }
        if has("background") {
            note(&mut self.limitations, "当前内嵌入口退出可能清理本次后代；尚未实现 F08 的通用后台服务接续，日志来源须另外确认。".into());
        }
        note(&mut self.limitations, "仅静态读取有限脚本和本地说明，未执行入口；不验证依赖、实际服务存活、Job 归属或日志是否可捕获。".into());
        let descriptions: Vec<_> = [
            ("foreground", "当前终端直接运行"),
            ("background", "后台或无窗口启动"),
            ("window", "另开独立窗口"),
            ("bundle", "涉及多个启动组件"),
            ("network", "涉及网络开放或共享"),
            ("variant", "包含运行变体参数"),
            ("log_viewer", "查看已有日志"),
            ("maintenance", "维护操作"),
            ("unknown", "仍有用途或流程未确认"),
        ]
        .iter()
        .filter(|(category, _)| self.categories.contains(*category))
        .map(|(_, description)| *description)
        .collect();
        let summary = format!(
            "{}{}。",
            if self.conditional {
                "存在适用条件；"
            } else {
                ""
            },
            descriptions.join("；")
        );
        let port = if !self.conditional && !self.incomplete && self.ports.len() == 1 {
            self.ports.iter().next().copied()
        } else {
            None
        };
        (
            CandidateAnalysis {
                categories: self.categories.into_iter().collect(),
                summary,
                evidence: self.evidence,
                conditions: self.conditions,
                limitations: self.limitations,
                managed_recommended: managed,
                window_recommended: window,
                managed_reason,
                window_reason,
            },
            port,
        )
    }
}

fn extension(path: &Path) -> String {
    path.extension()
        .unwrap_or_default()
        .to_string_lossy()
        .to_ascii_lowercase()
}
fn is_script(path: &Path) -> bool {
    matches!(extension(path).as_str(), "bat" | "cmd" | "ps1")
}
fn note(notes: &mut Vec<String>, message: String) {
    if notes.len() < MAX_NOTES && !notes.contains(&message) {
        notes.push(message);
    }
}
fn excerpt(source: &str, text: &str) -> String {
    let text: String = text.chars().take(220).collect();
    format!("{source}: {text}")
}
fn program(word: &str) -> String {
    let name = word
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(word)
        .to_ascii_lowercase();
    name.strip_suffix(".exe").unwrap_or(&name).to_string()
}
fn recognized_program(name: &str) -> bool {
    matches!(
        name,
        "call"
            | "start"
            | "start-process"
            | "python"
            | "pythonw"
            | "py"
            | "node"
            | "java"
            | "javaw"
            | "dotnet"
            | "npm"
            | "pnpm"
            | "yarn"
            | "pwsh"
            | "powershell"
            | "get-content"
            | "pip"
            | "msiexec"
            | "sc"
            | "taskkill"
    )
}
struct CommandWord {
    value: String,
    start: usize,
    quoted: bool,
}
fn shell_quote(character: char, powershell: bool) -> bool {
    character == '"' || (powershell && character == '\'')
}
fn command_words(line: &str, powershell: bool) -> Vec<CommandWord> {
    let mut words = Vec::new();
    let mut word = String::new();
    let mut quote = None;
    let mut start = None;
    let mut quoted = false;
    for (index, character) in line.char_indices() {
        if quote.is_none() && character.is_whitespace() {
            if let Some(start) = start.take() {
                words.push(CommandWord {
                    value: std::mem::take(&mut word),
                    start,
                    quoted,
                });
            }
            continue;
        }
        if start.is_none() {
            start = Some(index);
            quoted = shell_quote(character, powershell);
        }
        if Some(character) == quote {
            quote = None;
        } else if quote.is_none() && shell_quote(character, powershell) {
            quote = Some(character);
        } else {
            word.push(character);
        }
    }
    if let Some(start) = start {
        words.push(CommandWord {
            value: word,
            start,
            quoted,
        });
    }
    words
}
fn split_commands(line: &str, powershell: bool) -> Vec<&str> {
    let mut result = Vec::new();
    let mut quote = None;
    let mut start = 0;
    let mut previous = '\0';
    for (index, character) in line.char_indices() {
        if Some(character) == quote {
            quote = None;
        } else if quote.is_none() && shell_quote(character, powershell) {
            quote = Some(character);
        } else if quote.is_none()
            && (matches!(character, '&' | '|') || (powershell && character == ';'))
            && !matches!(previous, '>' | '^' | '`')
        {
            result.push(&line[start..index]);
            start = index + character.len_utf8();
        }
        previous = character;
    }
    result.push(&line[start..]);
    result
}
fn conditional_chain(line: &str, powershell: bool) -> bool {
    let mut quote = None;
    let mut previous = '\0';
    for character in line.chars() {
        if Some(character) == quote {
            quote = None;
        } else if quote.is_none() && shell_quote(character, powershell) {
            quote = Some(character);
        } else if quote.is_none() && matches!(character, '&' | '|') && character == previous {
            return true;
        }
        previous = character;
    }
    false
}
fn cmd_group(line: &str) -> bool {
    let mut quoted = false;
    let mut escaped = false;
    for character in line.chars() {
        if escaped {
            escaped = false;
            continue;
        }
        if character == '^' && !quoted {
            escaped = true;
        } else if character == '"' {
            quoted = !quoted;
        } else if !quoted && matches!(character, '(' | ')') {
            return true;
        }
    }
    false
}
fn strip_comments(line: &str, powershell: bool, block: &mut bool) -> String {
    if !powershell {
        return line.to_string();
    }
    let mut output = String::new();
    let mut characters = line.chars().peekable();
    let mut quote = None;
    while let Some(character) = characters.next() {
        if *block {
            if character == '#' && characters.peek() == Some(&'>') {
                characters.next();
                *block = false;
            }
        } else if Some(character) == quote {
            quote = None;
            output.push(character);
        } else if quote.is_none() && matches!(character, '\'' | '"') {
            quote = Some(character);
            output.push(character);
        } else if quote.is_none() && character == '<' && characters.peek() == Some(&'#') {
            characters.next();
            *block = true;
        } else if quote.is_none()
            && character == '#'
            && (output.is_empty()
                || output.ends_with(|c: char| {
                    c.is_whitespace() || matches!(c, ';' | '|' | '&' | '(' | '{')
                }))
        {
            break;
        } else {
            output.push(character);
        }
    }
    output
}
fn strip_html_comments(line: &str, block: &mut bool) -> String {
    let mut rest = line;
    let mut output = String::new();
    while !rest.is_empty() {
        if *block {
            if let Some(index) = rest.find("-->") {
                *block = false;
                rest = &rest[index + 3..];
            } else {
                break;
            }
        } else if let Some(index) = rest.find("<!--") {
            output.push_str(&rest[..index]);
            *block = true;
            rest = &rest[index + 4..];
        } else {
            output.push_str(rest);
            break;
        }
    }
    output
}
fn expand(text: &str, variables: &BTreeMap<String, String>) -> (String, bool) {
    let mut expanded = text
        .replace("%~dp0", "./")
        .replace("%~DP0", "./")
        .replace("${PSScriptRoot}", ".")
        .replace("$PSScriptRoot", ".")
        .replace("$psscriptroot", ".");
    for (name, value) in variables {
        // The input spelling is retained outside variable names.
        for marker in [format!("%{name}%"), name.clone()] {
            if !marker.starts_with('%') && !marker.starts_with('$') {
                continue;
            }
            let mut offset = 0;
            while let Some(index) = expanded[offset..].to_ascii_lowercase().find(&marker) {
                let index = offset + index;
                let end = index + marker.len();
                if marker.starts_with('$')
                    && expanded[end..]
                        .chars()
                        .next()
                        .is_some_and(|c| c.is_alphanumeric() || c == '_')
                {
                    offset = end;
                    continue;
                }
                expanded.replace_range(index..end, value);
                offset = index + value.len();
            }
        }
    }
    let unresolved = expanded.contains('%') || expanded.contains('$') || expanded.contains('!');
    (expanded, unresolved)
}
fn local_script(origin: &Path, token: &str) -> Option<PathBuf> {
    let normalized = token.replace('\\', "/");
    if normalized.contains(['%', '$', '!']) {
        return None;
    }
    let path = Path::new(&normalized);
    if !is_script(path) {
        return None;
    }
    let parent = origin.parent()?;
    let child = if path.is_absolute() {
        path.to_path_buf()
    } else {
        parent.join(path)
    };
    let resolved = child.canonicalize().ok()?;
    (resolved.parent() == Some(parent)).then_some(resolved)
}
fn runtime(first: &str, words: &[String]) -> bool {
    if words.len() < 2 {
        return false;
    }
    match first {
        "python" | "pythonw" | "py" => words
            .iter()
            .skip(1)
            .any(|word| word.ends_with(".py") || word == "-m"),
        "node" | "bun" | "deno" => words.iter().skip(1).any(|word| {
            word.ends_with(".js")
                || word.ends_with(".mjs")
                || word.ends_with(".cjs")
                || word.ends_with(".ts")
        }),
        "java" | "javaw" => words.iter().any(|word| word == "-jar"),
        "dotnet" => words
            .iter()
            .any(|word| word.ends_with(".dll") || word == "run"),
        // package.json scripts have not been read, so their implementation is unknown.
        _ => false,
    }
}
fn log_viewer(first: &str, words: &[String]) -> bool {
    let log_path = words
        .iter()
        .skip(1)
        .any(|word| word.ends_with(".log") || word.ends_with(".log*"));
    (first == "get-content"
        && words
            .iter()
            .any(|word| matches!(word.as_str(), "-wait" | "-tail")))
        || (matches!(first, "tail" | "type" | "cat" | "get-content") && log_path)
        || (matches!(first, "docker" | "podman") && words.get(1).is_some_and(|word| word == "logs"))
        || (first == "journalctl")
}
fn maintenance(first: &str, words: &[String]) -> bool {
    let arg = |value: &str| words.iter().skip(1).any(|word| word == value);
    matches!(
        first,
        "msiexec"
            | "taskkill"
            | "stop-process"
            | "restart-service"
            | "stop-service"
            | "remove-service"
            | "unregister-scheduledtask"
    ) || (first == "sc"
        && words
            .get(1)
            .is_some_and(|word| matches!(word.as_str(), "create" | "delete" | "stop" | "config")))
        || (first == "net" && arg("stop"))
        || (first == "netsh" && arg("advfirewall"))
        || (first == "git"
            && words
                .get(1)
                .is_some_and(|word| matches!(word.as_str(), "pull" | "clone" | "reset")))
        || (matches!(
            first,
            "pip" | "pip3" | "npm" | "pnpm" | "yarn" | "winget" | "choco"
        ) && words.get(1).is_some_and(|word| {
            matches!(
                word.as_str(),
                "install" | "uninstall" | "remove" | "update" | "upgrade"
            )
        }))
        || (matches!(first, "python" | "py" | "pythonw")
            && words.windows(2).any(|pair| {
                pair[0] == "-m" && matches!(pair[1].as_str(), "pip" | "venv" | "ensurepip")
            }))
}
fn network_and_variant(words: &[String], source: &str, original: &str, facts: &mut Facts) {
    let http_server = words
        .first()
        .is_some_and(|word| matches!(program(word).as_str(), "python" | "pythonw" | "py"))
        && words
            .windows(2)
            .any(|pair| pair[0] == "-m" && pair[1] == "http.server");
    let mut http_bind = false;
    for (index, word) in words.iter().enumerate() {
        let (key, inline) = word
            .split_once('=')
            .map_or((word.as_str(), None), |(key, value)| (key, Some(value)));
        if http_server && matches!(key, "--bind" | "-b") {
            http_bind = true;
        }
        if matches!(
            key,
            "--host"
                | "--listen"
                | "--bind"
                | "--address"
                | "--server-name"
                | "--server_name"
                | "--listen-address"
        ) || (http_server && key == "-b")
        {
            let value = inline.or_else(|| words.get(index + 1).map(String::as_str));
            if let Some(value) = value {
                let host = value.split('/').next().unwrap_or("");
                let address = host
                    .parse::<std::net::SocketAddr>()
                    .ok()
                    .map(|address| address.ip())
                    .or_else(|| {
                        host.trim_matches(['[', ']'])
                            .parse::<std::net::IpAddr>()
                            .ok()
                    });
                if host == "*" || address.is_some_and(|address| !address.is_loopback()) {
                    facts.category("network", source, original);
                } else if host != "localhost"
                    && !address.is_some_and(|address| address.is_loopback())
                {
                    facts.conditional(
                        source,
                        "监听地址不是已确认的本机回环地址；静态扫描不解析主机名或默认监听范围",
                    );
                }
            } else {
                facts.conditional(source, "监听参数未带明确地址，默认监听范围需确认");
            }
        }
        if matches!(key, "--share" | "--public") && !matches!(inline, Some("false" | "0" | "off")) {
            facts.category("network", source, original);
        }
        if matches!(
            key,
            "--cpu"
                | "--cpu-only"
                | "--gpu"
                | "--cuda"
                | "--device"
                | "--directml"
                | "--use-pytorch-cross-attention"
        ) {
            facts.category("variant", source, original);
            note(
                &mut facts.conditions,
                excerpt(
                    source,
                    "运行参数涉及 CPU/GPU 或其他变体；未验证本机硬件与依赖是否满足",
                ),
            );
        }
    }
    if http_server && !http_bind {
        facts.category("network", source, original);
        note(
            &mut facts.evidence,
            excerpt(
                source,
                "python -m http.server 未显式 --bind/-b，默认监听全部网卡",
            ),
        );
    }
}
fn mentions(line: &str, name: &str) -> bool {
    line.match_indices(name).any(|(index, _)| {
        let filename_char =
            |c: char| c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | '/' | '\\');
        let start = if line[..index].ends_with("./") {
            index - 2
        } else {
            index
        };
        !line[..start].chars().next_back().is_some_and(filename_char)
            && !line[index + name.len()..]
                .chars()
                .next()
                .is_some_and(filename_char)
    })
}

#[cfg(test)]
mod tests;
