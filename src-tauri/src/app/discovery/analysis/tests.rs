use super::*;
use crate::app::discovery::{command_for, scan, DirectoryScan, LaunchCandidate};

struct Fixture(PathBuf);
impl Fixture {
    fn new(files: &[(&str, &str)]) -> Self {
        let root = std::env::temp_dir().join(format!(
            "lch-f09-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&root).unwrap();
        let fixture = Self(root);
        for (name, text) in files {
            fixture.write(name, text.as_bytes());
        }
        fixture
    }
    fn write(&self, name: &str, bytes: &[u8]) {
        let path = self.0.join(name);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, bytes).unwrap();
    }
    fn scan(&self) -> DirectoryScan {
        scan(&self.0).unwrap()
    }
    fn analyzer(&self, names: &[&str], documents: &[&str]) -> Analyzer {
        let paths: Vec<_> = names.iter().map(|name| self.0.join(name)).collect();
        Analyzer::new(
            &self.0.canonicalize().unwrap(),
            documents
                .iter()
                .map(|name| self.0.join(name).canonicalize().unwrap())
                .collect(),
            &paths,
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn candidate<'a>(scan: &'a DirectoryScan, name: &str) -> &'a LaunchCandidate {
    scan.candidates
        .iter()
        .find(|candidate| {
            Path::new(&candidate.path)
                .file_name()
                .unwrap()
                .to_string_lossy()
                == name
        })
        .unwrap()
}
fn has(candidate: &LaunchCandidate, category: &str) -> bool {
    candidate
        .analysis
        .categories
        .iter()
        .any(|value| value == category)
}
fn not_recommended(candidate: &LaunchCandidate) {
    assert!(
        !candidate.analysis.managed_recommended,
        "{:?}",
        candidate.analysis
    );
    assert!(
        !candidate.analysis.window_recommended,
        "{:?}",
        candidate.analysis
    );
    assert!(!candidate.analysis.managed_reason.is_empty());
    assert!(!candidate.analysis.window_reason.is_empty());
}

#[test]
fn equivalent_content_is_independent_of_filename_and_both_can_be_recommended() {
    let fixture = Fixture::new(&[
        ("visible.cmd", "@echo off\npython main.py --port 8189"),
        ("uninstall.cmd", "@echo off\npython main.py --port 8189"),
        ("default.cmd", "@echo off\npython main.py --port 8189"),
    ]);
    let scan = fixture.scan();
    assert_eq!(scan.candidates.len(), 3);
    for entry in &scan.candidates {
        assert!(has(entry, "foreground"));
        assert!(!has(entry, "maintenance"));
        assert!(entry.analysis.managed_recommended);
        assert!(!entry.analysis.window_recommended);
        assert_eq!(entry.port, Some(8189));
    }
    assert_eq!(
        candidate(&scan, "visible.cmd").analysis.categories,
        candidate(&scan, "uninstall.cmd").analysis.categories
    );
}

#[test]
fn same_filename_in_different_projects_does_not_imply_same_behavior() {
    let foreground = Fixture::new(&[("start.cmd", "node server.mjs --port 5100")]);
    let background = Fixture::new(&[("start.cmd", "start /b python service.py --port 5100")]);
    let logs = Fixture::new(&[("start.cmd", "type runtime.log")]);
    assert!(
        candidate(&foreground.scan(), "start.cmd")
            .analysis
            .managed_recommended
    );
    let scan = background.scan();
    assert!(has(candidate(&scan, "start.cmd"), "background"));
    not_recommended(candidate(&scan, "start.cmd"));
    let scan = logs.scan();
    assert!(has(candidate(&scan, "start.cmd"), "log_viewer"));
    not_recommended(candidate(&scan, "start.cmd"));
}

#[test]
fn comments_and_printed_commands_cannot_change_purpose_or_prefill_port() {
    let fixture = Fixture::new(&[
        ("one.cmd", ":: start /b python x.py --port 9000\nrem msiexec /x product\necho tail -f app.log --port 7000\nnode service.js --port 5100 & rem --host 0.0.0.0"),
        ("two.ps1", "<#\nStart-Process python -WindowStyle Hidden\nGet-Content app.log -Wait\n#>\n# --port 9999\nWrite-Host 'msiexec /x product --host 0.0.0.0'\npython app.py --port 5100 # --port 7200 --share"),
    ]);
    for entry in &fixture.scan().candidates {
        assert_eq!(entry.analysis.categories, vec!["foreground"]);
        assert_eq!(entry.port, Some(5100));
        assert!(entry.analysis.managed_recommended);
    }
}

#[test]
fn conditions_and_environment_are_reported_without_selecting_a_branch() {
    let fixture = Fixture::new(&[
        ("mode.cmd", "if \"%MODE%\"==\"lan\" python app.py --host 0.0.0.0 --port 5100\npython app.py --port %PORT%"),
        ("mode.ps1", "$port = $env:PORT\nif ($env:MODE) {\npython app.py --port $port\n}"),
        ("default.cmd", "if not defined PORT set PORT=5100\npython app.py --port %PORT%"),
    ]);
    let scan = fixture.scan();
    for entry in &scan.candidates {
        assert!(!entry.analysis.conditions.is_empty());
        assert_eq!(entry.port, None);
        not_recommended(entry);
    }
    assert!(has(candidate(&scan, "mode.cmd"), "network"));
}

#[test]
fn simple_literal_assignments_can_resolve_port_without_executing_the_script() {
    let fixture = Fixture::new(&[
        (
            "local.cmd",
            "set \"PORT=5100\"\npython app.py --port %PORT%",
        ),
        (
            "local.ps1",
            "$env:PORT = '5101'\nnode app.js --port $env:PORT",
        ),
    ]);
    let scan = fixture.scan();
    assert_eq!(candidate(&scan, "local.cmd").port, Some(5100));
    assert_eq!(candidate(&scan, "local.ps1").port, Some(5101));
    for entry in &scan.candidates {
        assert!(entry.analysis.managed_recommended);
    }
}

#[test]
fn local_wrapper_retains_initialization_command_cwd_and_child_evidence() {
    let fixture = Fixture::new(&[
        (
            "entry.cmd",
            "@echo off\nchcp 65001\ncall \"%~dp0worker.cmd\"",
        ),
        ("worker.cmd", "python app.py --port 5100"),
    ]);
    let scan = fixture.scan();
    let entry = candidate(&scan, "entry.cmd");
    assert_eq!(
        entry.command,
        command_for(&fixture.0.canonicalize().unwrap().join("entry.cmd")).replace(r"\\?\", "")
    );
    assert!(!entry.command.contains("app.py"));
    assert_eq!(entry.port, Some(5100));
    assert!(entry.analysis.managed_recommended);
    assert!(entry
        .analysis
        .evidence
        .iter()
        .any(|line| line.contains("worker.cmd:1")));
    assert!(entry
        .analysis
        .evidence
        .iter()
        .any(|line| line.contains("保留原入口及初始化")));
    assert_eq!(
        Path::new(&entry.cwd).canonicalize().unwrap(),
        fixture.0.canonicalize().unwrap()
    );
}

#[test]
fn wrapper_environment_is_not_invented_for_child_and_cycles_are_bounded() {
    let fixture = Fixture::new(&[
        ("parent.cmd", "set PORT=5100\ncall child.cmd"),
        ("child.cmd", "python app.py --port %PORT%"),
        ("a.cmd", "call b.cmd"),
        ("b.cmd", "call a.cmd"),
    ]);
    let scan = fixture.scan();
    for name in ["parent.cmd", "child.cmd", "a.cmd", "b.cmd"] {
        not_recommended(candidate(&scan, name));
    }
    assert_eq!(candidate(&scan, "parent.cmd").port, None);
    assert!(candidate(&scan, "a.cmd")
        .analysis
        .limitations
        .iter()
        .any(|line| line.contains("循环")));
}

#[test]
fn wrapper_depth_and_same_directory_rules_stop_unbounded_reads() {
    let fixture = Fixture::new(&[
        ("a.cmd", "call b.cmd"),
        ("b.cmd", "call c.cmd"),
        ("c.cmd", "call d.cmd"),
        ("d.cmd", "node app.js --port 5100"),
        ("elsewhere.cmd", "call sub/worker.cmd"),
        ("sub/worker.cmd", "node app.js --port 5101"),
    ]);
    let scan = fixture.scan();
    let entry = candidate(&scan, "a.cmd");
    not_recommended(entry);
    assert!(entry
        .analysis
        .limitations
        .iter()
        .any(|line| line.contains("两层")));
    let entry = candidate(&scan, "elsewhere.cmd");
    not_recommended(entry);
    assert!(entry
        .analysis
        .limitations
        .iter()
        .any(|line| line.contains("同目录")));
}

#[test]
fn log_viewing_and_maintenance_are_visible_and_never_default_launches() {
    let fixture = Fixture::new(&[
        ("visible.ps1", "Get-Content ./service.log -Tail 20 -Wait"),
        ("uninstall.cmd", "msiexec /x {product}"),
        ("remove.cmd", "python -m pip uninstall package"),
        ("start.cmd", "netsh advfirewall firewall add rule name=test"),
        ("refresh.cmd", "git pull"),
        ("tail.cmd", "type app.log"),
        ("reset.ps1", "Stop-Process -Name python"),
    ]);
    let scan = fixture.scan();
    assert_eq!(scan.candidates.len(), 7);
    for entry in &scan.candidates {
        not_recommended(entry);
    }
    for name in [
        "uninstall.cmd",
        "remove.cmd",
        "start.cmd",
        "refresh.cmd",
        "reset.ps1",
    ] {
        assert!(has(candidate(&scan, name), "maintenance"));
    }
    for name in ["visible.ps1", "tail.cmd"] {
        assert!(has(candidate(&scan, name), "log_viewer"));
    }
}

#[test]
fn wrapped_log_and_maintenance_commands_are_not_mistaken_for_launches() {
    let fixture = Fixture::new(&[
        ("one.cmd", "start \"\" type app.log"),
        (
            "two.ps1",
            "Start-Process -FilePath msiexec -ArgumentList '/x {product}'",
        ),
    ]);
    let scan = fixture.scan();
    assert!(has(candidate(&scan, "one.cmd"), "log_viewer"));
    assert!(has(candidate(&scan, "two.ps1"), "maintenance"));
    for entry in &scan.candidates {
        not_recommended(entry);
    }
}

#[test]
fn network_and_localhost_are_distinguished_without_dns_or_launching() {
    let fixture = Fixture::new(&[
        ("all.cmd", "python app.py --port 5100 --host 0.0.0.0"),
        ("lan.cmd", "node app.js --port 5100 --bind=192.168.1.10"),
        ("v6.cmd", "node app.js --port 5100 --host ::"),
        ("share.cmd", "python app.py --port 5100 --share"),
        (
            "local.cmd",
            "python app.py --port 5100 --host 127.0.0.1 --share=false",
        ),
        ("v6-local.cmd", "node app.js --port 5100 --host ::1"),
        ("dns.cmd", "node app.js --port 5100 --host office-machine"),
    ]);
    let scan = fixture.scan();
    for name in ["all.cmd", "lan.cmd", "v6.cmd", "share.cmd"] {
        let entry = candidate(&scan, name);
        assert!(has(entry, "network"));
        not_recommended(entry);
    }
    for name in ["local.cmd", "v6-local.cmd"] {
        let entry = candidate(&scan, name);
        assert!(!has(entry, "network"));
        assert!(entry.analysis.managed_recommended);
    }
    not_recommended(candidate(&scan, "dns.cmd"));
}

#[test]
fn managed_and_existing_window_targets_have_separate_reasons() {
    let fixture = Fixture::new(&[
        ("front.cmd", "python app.py --port 5100"),
        ("window.cmd", "start \"App\" python app.py --port 5100"),
        (
            "hidden.ps1",
            "Start-Process -FilePath python -ArgumentList 'app.py --port 5100' -WindowStyle Hidden",
        ),
        (
            "wait.ps1",
            "Start-Process -FilePath python -ArgumentList 'app.py --port 5100' -Wait -NoNewWindow",
        ),
    ]);
    let scan = fixture.scan();
    let front = candidate(&scan, "front.cmd");
    assert!(front.analysis.managed_recommended && !front.analysis.window_recommended);
    let window = candidate(&scan, "window.cmd");
    assert!(!window.analysis.managed_recommended && window.analysis.window_recommended);
    assert!(window.analysis.window_reason.contains("Job"));
    assert!(window
        .analysis
        .limitations
        .iter()
        .any(|line| line.contains("输出不会自动进入")));
    let hidden = candidate(&scan, "hidden.ps1");
    assert!(has(hidden, "background"));
    not_recommended(hidden);
    assert!(hidden
        .analysis
        .limitations
        .iter()
        .any(|line| line.contains("尚未实现 F08")));
    assert!(candidate(&scan, "wait.ps1").analysis.managed_recommended);
    assert_ne!(front.analysis.managed_reason, front.analysis.window_reason);
}

#[test]
fn representative_stack_bundle_and_cpu_gpu_variants_are_content_based() {
    let fixture = Fixture::new(&[
        (
            "all.cmd",
            "start \"API\" python api.py --port 5100\nstart \"UI\" node ui.js --port 5101",
        ),
        ("lean.cmd", "python main.py --port 8188 --cpu"),
        (
            "accelerated.cmd",
            "python main.py --port 8188 --device cuda",
        ),
        ("cpu.cmd", "python main.py --port 8188"),
    ]);
    let scan = fixture.scan();
    let all = candidate(&scan, "all.cmd");
    assert!(has(all, "bundle") && has(all, "window"));
    assert_eq!(all.port, None);
    assert!(!all.analysis.managed_recommended && all.analysis.window_recommended);
    for name in ["lean.cmd", "accelerated.cmd"] {
        assert!(has(candidate(&scan, name), "variant"));
    }
    assert!(!has(candidate(&scan, "cpu.cmd"), "variant"));
}

#[test]
fn single_unknown_candidate_always_has_analysis_and_no_recommendation() {
    let fixture = Fixture::new(&[("start.exe", "not a PE file")]);
    let scan = fixture.scan();
    assert_eq!(scan.candidates.len(), 1);
    let entry = &scan.candidates[0];
    assert!(has(entry, "unknown"));
    not_recommended(entry);
    assert!(!entry.analysis.summary.is_empty());
    assert!(!entry.analysis.limitations.is_empty());
    let json = serde_json::to_value(entry).unwrap();
    for key in ["path", "command", "cwd", "port", "analysis"] {
        assert!(json.get(key).is_some());
    }
    for key in [
        "categories",
        "summary",
        "evidence",
        "conditions",
        "limitations",
        "managedRecommended",
        "windowRecommended",
        "managedReason",
        "windowReason",
    ] {
        assert!(json["analysis"].get(key).is_some());
    }
}

#[test]
fn use_documents_only_when_the_named_candidate_and_purpose_are_unambiguous() {
    let fixture = Fixture::new(&[
        ("entry.cmd", "node app.js"),
        ("local.cmd", "node app.js --port 5100"),
        ("unins000.exe", "opaque executable"),
        ("README.md", "`entry.cmd` runs in the foreground; foreground server.\n`unins000.exe`: uninstall this application.\n`local.cmd` does not allow LAN access.\n`entry.cmd` and `local.cmd` are alternatives for network sharing.\n<!-- `local.cmd`: background service -->"),
    ]);
    let scan = fixture.scan();
    assert!(candidate(&scan, "entry.cmd").analysis.managed_recommended);
    assert!(candidate(&scan, "entry.cmd")
        .analysis
        .evidence
        .iter()
        .any(|line| line.contains("README.md:1")));
    let local = candidate(&scan, "local.cmd");
    assert!(!has(local, "network") && !has(local, "background"));
    let uninstall = candidate(&scan, "unins000.exe");
    assert!(has(uninstall, "maintenance"));
    not_recommended(uninstall);
}

#[test]
fn docs_do_not_promote_unknown_execution_and_similarly_named_files_do_not_match() {
    let fixture = Fixture::new(&[
        ("run.cmd", "echo ready"),
        ("rerun.cmd", "node app.js --port 5100"),
        (
            "README.md",
            "`run.cmd`: foreground server.\n`rerun.cmd`: background service.",
        ),
    ]);
    let scan = fixture.scan();
    let entry = candidate(&scan, "run.cmd");
    assert!(!has(entry, "background"));
    not_recommended(entry);
    not_recommended(candidate(&scan, "rerun.cmd"));
}

#[test]
fn generic_words_and_interpreter_invocation_alone_do_not_prove_service_purpose() {
    let fixture = Fixture::new(&[
        (
            "network_gpu_uninstall.cmd",
            "echo server background network GPU uninstall\npython helper.py",
        ),
        ("known.cmd", "python -m http.server 8000"),
        ("package.cmd", "npm run start"),
        (
            "option.cmd",
            "node app.js --port 5100 --description background",
        ),
    ]);
    let scan = fixture.scan();
    let unknown = candidate(&scan, "network_gpu_uninstall.cmd");
    assert!(has(unknown, "unknown"));
    for category in ["background", "network", "variant", "maintenance"] {
        assert!(!has(unknown, category));
    }
    not_recommended(unknown);
    assert!(has(candidate(&scan, "known.cmd"), "network"));
    not_recommended(candidate(&scan, "known.cmd"));
    not_recommended(candidate(&scan, "package.cmd"));
    assert!(!has(candidate(&scan, "option.cmd"), "background"));
}

#[test]
fn continuations_uppercase_programs_and_bom_are_supported_but_bad_quotes_are_not() {
    let fixture = Fixture::new(&[
        (
            "one.cmd",
            "\u{feff}@echo off\nPYTHON.EXE app.py ^\n --port 5100",
        ),
        ("two.ps1", "node app.mjs `\n --port 5101"),
        ("broken.cmd", "python app.py --port \"5100"),
    ]);
    let scan = fixture.scan();
    assert_eq!(candidate(&scan, "one.cmd").port, Some(5100));
    assert_eq!(candidate(&scan, "two.ps1").port, Some(5101));
    assert!(candidate(&scan, "one.cmd").analysis.managed_recommended);
    not_recommended(candidate(&scan, "broken.cmd"));
}

#[test]
fn oversized_non_utf8_and_total_read_budget_never_use_partial_content() {
    let fixture = Fixture::new(&[
        ("large.cmd", ""),
        ("encoding.cmd", ""),
        ("small.cmd", "python app.py --port 5100"),
    ]);
    let mut large = b"python app.py --port 5100\n".to_vec();
    large.resize(MAX_FILE_BYTES + 1, b' ');
    fixture.write("large.cmd", &large);
    fixture.write("encoding.cmd", &[0xff, 0xfe, 0, 0]);
    let scan = fixture.scan();
    for name in ["large.cmd", "encoding.cmd"] {
        let entry = candidate(&scan, name);
        assert!(has(entry, "unknown"));
        assert_eq!(entry.port, None);
        not_recommended(entry);
    }
    let mut analyzer = fixture.analyzer(&["small.cmd"], &[]);
    analyzer.bytes_left = 8;
    let (analysis, port) = analyzer.analyze(&fixture.0.join("small.cmd"));
    assert_eq!(port, None);
    assert!(!analysis.managed_recommended && !analysis.window_recommended);
    assert_eq!(analyzer.bytes_left, 0);
    assert!(analysis
        .limitations
        .iter()
        .any(|line| line.contains("限额")));
}

#[test]
fn cached_reads_share_a_fixed_global_byte_and_file_budget() {
    let fixture = Fixture::new(&[("one.cmd", "python app.py --port 5100")]);
    let mut analyzer = fixture.analyzer(&["one.cmd"], &[]);
    let path = fixture.0.join("one.cmd").canonicalize().unwrap();
    analyzer.analyze(&path);
    let remaining = analyzer.bytes_left;
    analyzer.analyze(&path);
    assert_eq!(analyzer.bytes_left, remaining);
    assert_eq!(analyzer.cache.len(), 1);
    for index in 0..MAX_READ_FILES {
        let name = format!("f{index}.cmd");
        fixture.write(&name, b"rem comment");
        analyzer.analyze(&fixture.0.join(&name));
    }
    assert_eq!(analyzer.cache.len(), MAX_READ_FILES);
    assert!(analyzer.bytes_left > 0);
}

#[test]
fn ps1_uses_pwsh_and_discovery_never_executes_fixture_payloads() {
    let fixture = Fixture::new(&[(
        "entry.ps1",
        "New-Item marker-never-created\npython app.py --port 5100",
    )]);
    let scan = fixture.scan();
    let entry = candidate(&scan, "entry.ps1");
    assert!(entry.command.starts_with("pwsh -NoProfile -File \""));
    assert!(!fixture.0.join("marker-never-created").exists());
    assert_eq!(scan.candidates.len(), 1);
}

#[test]
fn conditional_chains_skip_printed_or_commented_parameters() {
    let fixture = Fixture::new(&[
        ("chain.cmd", "node app.js --port 5100 && rem --host 0.0.0.0\nnode app.js --port 5100 || echo --share"),
        ("literal.cmd", "node app.js --port 5100 --description 'a&&b'"),
        ("literal.ps1", "node app.js --port 5100 --description 'a&&b'"),
        ("double.cmd", "node app.js --port 5100 --description \"a&&b\""),
    ]);
    let scan = fixture.scan();
    let chain = candidate(&scan, "chain.cmd");
    assert!(!has(chain, "network"));
    assert!(!chain.analysis.conditions.is_empty());
    assert_eq!(chain.port, None);
    not_recommended(chain);
    let literal = candidate(&scan, "literal.cmd");
    assert!(!literal.analysis.conditions.is_empty());
    assert_eq!(literal.port, None);
    not_recommended(literal);
    for name in ["literal.ps1", "double.cmd"] {
        assert!(candidate(&scan, name).analysis.managed_recommended);
    }
}

#[test]
fn quoted_description_is_not_a_real_port_argument() {
    let fixture = Fixture::new(&[
        (
            "helper.cmd",
            "python helper.py --description \"--port 5100\"",
        ),
        (
            "actual.cmd",
            "python app.py --port \"5100\" --description \"--port 9999\"",
        ),
    ]);
    let scan = fixture.scan();
    let helper = candidate(&scan, "helper.cmd");
    assert_eq!(helper.port, None);
    assert!(has(helper, "unknown"));
    not_recommended(helper);
    let actual = candidate(&scan, "actual.cmd");
    assert_eq!(actual.port, Some(5100));
    assert!(actual.analysis.managed_recommended);
}

#[test]
fn opening_a_window_does_not_confirm_daily_service_purpose() {
    let fixture = Fixture::new(&[("helper.cmd", "start \"\" python helper.py")]);
    let scan = fixture.scan();
    let entry = candidate(&scan, "helper.cmd");
    assert!(has(entry, "window") && has(entry, "unknown"));
    not_recommended(entry);
}

#[test]
fn http_server_requires_an_explicit_loopback_bind_for_either_recommendation() {
    let fixture = Fixture::new(&[
        ("default.cmd", "python -m http.server 8000"),
        (
            "default-window.cmd",
            "start \"HTTP\" python -m http.server 8000",
        ),
        ("local.cmd", "python -m http.server 8000 --bind 127.0.0.1"),
        (
            "local-window.cmd",
            "start \"HTTP\" python -m http.server 8000 --bind=localhost",
        ),
        ("short.cmd", "python -m http.server 8000 -b ::1"),
        (
            "unconfirmed.cmd",
            "python -m http.server 8000 --bind office-machine",
        ),
    ]);
    let scan = fixture.scan();
    for name in ["default.cmd", "default-window.cmd"] {
        let entry = candidate(&scan, name);
        assert!(has(entry, "network"));
        assert_eq!(entry.port, None); // Positional HTTP ports are not prefill hints.
        not_recommended(entry);
    }
    for name in ["local.cmd", "short.cmd"] {
        let entry = candidate(&scan, name);
        assert!(!has(entry, "network"));
        assert!(entry.analysis.managed_recommended);
    }
    assert!(
        candidate(&scan, "local-window.cmd")
            .analysis
            .window_recommended
    );
    not_recommended(candidate(&scan, "unconfirmed.cmd"));
}

#[test]
fn cmd_unquoted_multiword_variables_cannot_hide_network_arguments() {
    let fixture = Fixture::new(&[
        (
            "args.cmd",
            "set \"ARGS=--host 0.0.0.0\"\npython app.py --port 5100 %ARGS%",
        ),
        (
            "all.cmd",
            "set \"ARGS=--port 5100 --bind 192.168.1.10\"\nnode app.js %ARGS%",
        ),
        (
            "local.cmd",
            "set \"ARGS=--port 5100 --host 127.0.0.1\"\npython app.py %ARGS%",
        ),
    ]);
    let scan = fixture.scan();
    for name in ["args.cmd", "all.cmd"] {
        let entry = candidate(&scan, name);
        assert!(has(entry, "network"));
        not_recommended(entry);
    }
    let local = candidate(&scan, "local.cmd");
    assert_eq!(local.port, Some(5100));
    assert!(local.analysis.managed_recommended);
}

#[test]
fn cmd_scopes_and_early_expansion_remain_unconfirmed() {
    let fixture = Fixture::new(&[
        ("scope.cmd", "set HOST=0.0.0.0\nsetlocal\nset HOST=127.0.0.1\nendlocal\npython app.py --port 5100 --host %HOST%"),
        ("group.cmd", "set HOST=0.0.0.0\n(\nset HOST=127.0.0.1\npython app.py --port 5100 --host %HOST%\n)"),
        ("line.cmd", "set HOST=0.0.0.0\nset HOST=127.0.0.1 & python app.py --port 5100 --host %HOST%"),
    ]);
    let scan = fixture.scan();
    for entry in &scan.candidates {
        assert!(!entry.analysis.conditions.is_empty());
        assert_eq!(entry.port, None);
        not_recommended(entry);
    }
    assert!(candidate(&scan, "scope.cmd")
        .analysis
        .conditions
        .iter()
        .any(|line| line.contains("作用域")));
    assert!(candidate(&scan, "group.cmd")
        .analysis
        .conditions
        .iter()
        .any(|line| line.contains("提前展开")));
}

#[test]
fn strings_and_start_titles_cannot_supply_service_ports() {
    let fixture = Fixture::new(&[
        ("literal.cmd", "node helper.js \"--port 5100\""),
        ("title.cmd", "start \"--port 5100\" node helper.js"),
        ("argument.cmd", "start \"\" node helper.js \"--port 5100\""),
        (
            "wait-title.cmd",
            "start /wait \"--port 5100\" node helper.js",
        ),
        (
            "actual.cmd",
            "start \"--port 9999\" node app.js --port \"5100\"",
        ),
        (
            "host-title.cmd",
            "start \"--host=0.0.0.0\" node app.js --port 5100",
        ),
    ]);
    let scan = fixture.scan();
    for name in ["literal.cmd", "title.cmd", "argument.cmd", "wait-title.cmd"] {
        let entry = candidate(&scan, name);
        assert_eq!(entry.port, None);
        not_recommended(entry);
    }
    let actual = candidate(&scan, "actual.cmd");
    assert_eq!(actual.port, Some(5100));
    assert!(actual.analysis.window_recommended);
    let title = candidate(&scan, "host-title.cmd");
    assert!(!has(title, "network"));
    assert!(title.analysis.window_recommended);
}

#[test]
fn cmd_labels_consume_the_whole_line_and_ps_url_fragments_are_arguments() {
    let fixture = Fixture::new(&[
        ("label.cmd", ":: Example & python app.py --port 5100"),
        ("chain-label.cmd", ":: Example && python app.py --port 5100"),
        (
            "url.ps1",
            "python app.py --port 5100 --url https://localhost/#home --host 0.0.0.0",
        ),
        ("comment.ps1", "python app.py --port 5100 # --host 0.0.0.0"),
    ]);
    let scan = fixture.scan();
    for name in ["label.cmd", "chain-label.cmd"] {
        let entry = candidate(&scan, name);
        assert!(!has(entry, "foreground"));
        assert_eq!(entry.port, None);
        not_recommended(entry);
    }
    let url = candidate(&scan, "url.ps1");
    assert!(has(url, "network"));
    not_recommended(url);
    let comment = candidate(&scan, "comment.ps1");
    assert!(!has(comment, "network"));
    assert!(comment.analysis.managed_recommended);
}

#[test]
fn start_switches_precede_titles_without_changing_the_target() {
    let fixture = Fixture::new(&[
        ("wait.cmd", "start /wait \"API\" python app.py --port 5100"),
        ("background.cmd", "start /b \"\" python app.py --port 5100"),
        (
            "title-first.cmd",
            "start \"API\" /wait python app.py --port 5100",
        ),
    ]);
    let scan = fixture.scan();
    for name in ["wait.cmd", "title-first.cmd"] {
        let entry = candidate(&scan, name);
        assert!(has(entry, "window"));
        assert!(!has(entry, "unknown"));
        assert_eq!(entry.port, Some(5100));
        assert!(entry.analysis.window_recommended);
    }
    let background = candidate(&scan, "background.cmd");
    assert!(has(background, "background"));
    assert!(!has(background, "unknown"));
    not_recommended(background);
}

#[test]
fn cmd_wrappers_recurse_with_a_bound_and_keep_actual_argument_boundaries() {
    let fixture = Fixture::new(&[
        ("quoted.cmd", "cmd /c \"python app.py --port 5100\""),
        ("window.cmd", "cmd /c start \"\" python app.py --port 5100"),
        (
            "quoted-helper.cmd",
            "cmd /c start \"\" node helper.js \"--port 5100\"",
        ),
        (
            "deep.cmd",
            "cmd /c cmd /c cmd /c cmd /c cmd /c python app.py --port 5100",
        ),
    ]);
    let scan = fixture.scan();
    let quoted = candidate(&scan, "quoted.cmd");
    assert!(quoted.analysis.managed_recommended);
    assert_eq!(quoted.port, Some(5100));
    let window = candidate(&scan, "window.cmd");
    assert!(window.analysis.window_recommended);
    assert_eq!(window.port, Some(5100));
    for name in ["quoted-helper.cmd", "deep.cmd"] {
        not_recommended(candidate(&scan, name));
    }
    assert_eq!(candidate(&scan, "quoted-helper.cmd").port, None);
    assert!(candidate(&scan, "deep.cmd")
        .analysis
        .limitations
        .iter()
        .any(|line| line.contains("四层")));
}

#[test]
fn readme_evidence_is_bound_to_relative_paths_not_deduplicated_basenames() {
    let fixture = Fixture::new(&[
        ("run.cmd", "node helper.js"),
        ("sub/run.cmd", "node helper.js"),
        ("README.md", "`sub/run.cmd`: foreground server."),
    ]);
    let scan = fixture.scan();
    let root = fixture.0.join("run.cmd").canonicalize().unwrap();
    let sub = fixture.0.join("sub/run.cmd").canonicalize().unwrap();
    let root_entry = scan
        .candidates
        .iter()
        .find(|entry| Path::new(&entry.path).canonicalize().unwrap() == root)
        .unwrap();
    let sub_entry = scan
        .candidates
        .iter()
        .find(|entry| Path::new(&entry.path).canonicalize().unwrap() == sub)
        .unwrap();
    not_recommended(root_entry);
    assert!(!root_entry
        .analysis
        .evidence
        .iter()
        .any(|line| line.contains("README")));
    assert!(sub_entry.analysis.managed_recommended);
    fixture.write(
        "README.md",
        b"`run.cmd` and `sub/run.cmd`: foreground server.",
    );
    for entry in &fixture.scan().candidates {
        not_recommended(entry);
    }
    fixture.write("README.md", b"`./run.cmd`: foreground server.");
    fixture.write("sub/README.md", b"`run.cmd`: foreground server.");
    assert!(fixture
        .scan()
        .candidates
        .iter()
        .all(|entry| entry.analysis.managed_recommended));
}

#[test]
fn conditional_readme_prose_cannot_unconditionally_recommend_an_entry() {
    let fixture = Fixture::new(&[
        ("entry.cmd", "node app.js --port 5100"),
        ("other.cmd", "node app.js --port 5100"),
        ("README.md", "`entry.cmd`: foreground server if MODE=server.\n`other.cmd`: foreground server when MODE=server."),
    ]);
    for entry in &fixture.scan().candidates {
        assert!(!entry.analysis.conditions.is_empty());
        assert_eq!(entry.port, None);
        not_recommended(entry);
    }
}

#[test]
fn exit_stops_evidence_at_the_end_of_the_current_script_or_shell() {
    let fixture = Fixture::new(&[
        ("exit.cmd", "exit /b0\npython app.py --port 5100"),
        ("line.cmd", "exit /b 0 & python app.py --port 5100"),
        ("exit.ps1", "exit 0\npython app.py --port 5100"),
        ("line.ps1", "exit 0; python app.py --port 5100"),
        ("child.cmd", "exit /b 0\npython unreachable.py --port 9999"),
        ("parent.cmd", "call child.cmd\npython app.py --port 5100"),
        (
            "subshell.cmd",
            "cmd /c exit /b 0\npython app.py --port 5100",
        ),
    ]);
    let scan = fixture.scan();
    for name in ["exit.cmd", "line.cmd", "exit.ps1", "line.ps1", "child.cmd"] {
        let entry = candidate(&scan, name);
        assert!(!has(entry, "foreground"));
        assert_eq!(entry.port, None);
        assert!(!entry
            .analysis
            .evidence
            .iter()
            .any(|line| line.contains(".py")));
        not_recommended(entry);
    }
    for name in ["parent.cmd", "subshell.cmd"] {
        let entry = candidate(&scan, name);
        assert_eq!(entry.port, Some(5100));
        assert!(entry.analysis.managed_recommended);
        assert!(!entry
            .analysis
            .evidence
            .iter()
            .any(|line| line.contains("unreachable.py")));
    }
}

#[test]
fn cmd_calls_do_not_reuse_environment_values_changed_by_the_child() {
    let fixture = Fixture::new(&[
        (
            "parent.cmd",
            "set HOST=127.0.0.1\ncall child.cmd\npython app.py --port 5100 --host %HOST%",
        ),
        ("child.cmd", "set HOST=0.0.0.0"),
    ]);
    let scan = fixture.scan();
    let entry = candidate(&scan, "parent.cmd");
    not_recommended(entry);
    assert_eq!(entry.port, None);
    assert!(!entry.analysis.conditions.is_empty());
}

#[test]
fn cmd_script_without_call_transfers_control_instead_of_returning() {
    let fixture = Fixture::new(&[
        ("tail.cmd", "child.cmd\npython unreachable.py --port 9999"),
        ("child.cmd", "echo finished"),
        ("call.cmd", "call child.cmd\npython app.py --port 5100"),
        (
            "wrapper.cmd",
            "worker.cmd\npython unreachable.py --port 9999",
        ),
        ("worker.cmd", "python app.py --port 5100"),
    ]);
    let scan = fixture.scan();
    let tail = candidate(&scan, "tail.cmd");
    not_recommended(tail);
    assert_eq!(tail.port, None);
    for name in ["call.cmd", "wrapper.cmd"] {
        let entry = candidate(&scan, name);
        assert_eq!(entry.port, Some(5100));
        assert!(entry.analysis.managed_recommended);
    }
    for name in ["tail.cmd", "wrapper.cmd"] {
        assert!(!candidate(&scan, name)
            .analysis
            .evidence
            .iter()
            .any(|line| line.contains("unreachable.py")));
    }
}

#[test]
fn preexisting_scan_limits_and_dependency_exclusions_remain_in_force() {
    let fixture = Fixture::new(&[
        ("node_modules/no.cmd", "node x.js --port 9000"),
        (".venv/no.cmd", "python x.py --port 9000"),
        ("one/two/three/no.cmd", "node x.js --port 9000"),
    ]);
    assert!(fixture.scan().candidates.is_empty());
    for index in 0..MAX_CANDIDATES + 3 {
        fixture.write(&format!("{index}.cmd"), b"python app.py --port 5100");
    }
    let scan = fixture.scan();
    assert_eq!(scan.candidates.len(), MAX_CANDIDATES);
    assert!(!scan.warnings.is_empty());
    assert!(scan
        .candidates
        .iter()
        .all(|entry| !entry.analysis.summary.is_empty()));
}
