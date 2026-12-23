import { describe, expect, it } from "vitest";
import { checkCommand, findDangers, findPwshDangers, guardEnv, stdinIsScript } from "../src/guard.js";

const deny = { allowPower: false, allowPkg: false };

describe("findDangers", () => {
  it.each([
    "reboot",
    "true || reboot",
    "sudo reboot",
    "sudo -u root /sbin/shutdown -h now",
    "echo bye; poweroff",
    "cd / && halt -p",
    "systemctl reboot",
    "systemctl --no-block poweroff",
    "init 6",
    "timeout 5 reboot",
    "FOO=1 env -i reboot",
    'bash -c "echo hi; reboot"',
    "sh -c 'shutdown -r +1'",
    'echo "$(reboot)"',
    "echo `halt`",
    "(sleep 1; reboot) &",
    "x=1\nreboot",
    'echo "$(date)"; reboot', 'echo "`date`"; reboot', 'x="$(uptime)"\nreboot',
    'echo "$(echo "$(date)")"; reboot', 'echo "$( (a; b) )"; reboot', 'echo "$((1+2))"; reboot',
    'echo "$(echo "$(reboot)")"', String.raw`bash -c "echo \"$(date)\"; reboot"`,
    "# it's\nreboot", "echo a#b; reboot", "sudo \\\nreboot", "reb\\\noot",
    "cat <<EOF\nit's\nEOF\nreboot", "cat <<-'EOF'\nit's\n\treboot\n\tEOF",
    'cat <<"END"\n"\nEND\nreboot',
    "/usr/bin/sudo reboot", ">/dev/null reboot", "2> /tmp/x sudo reboot", "2>&1 reboot",
    "nsenter -t 1 -m -u -i -n -p -- reboot", "systemd-run -p Nice=5 --unit job reboot",
    "chroot --userspec root /mnt reboot", "flock -w 1 /tmp/lock reboot", "flock /tmp/lock -c 'date; reboot'",
    "flock --fd=3 -c 'date; reboot'", "coproc reboot", "coproc job { reboot; }",
  ])("识别为电源类命令：%s", (cmd) => {
    expect(findDangers(cmd).map((d) => d.kind)).toContain("power");
  });

  it.each([
    "apt-get install -y curl",
    "DEBIAN_FRONTEND=noninteractive apt-get --no-install-recommends -y install curl",
    "sudo apt remove nginx",
    "apt purge x",
    "apt-get dist-upgrade",
    "yum install -y htop",
    "dnf remove x",
    "apk add curl",
    "dpkg -i x.deb",
    "dpkg --configure -a",
    "apt-get update && apt-get upgrade -y",
    ...["dnf", "yum"].flatMap((name) => [
      "update", "upgrade-minimal", "update-minimal", "localinstall", "groupinstall", "groupupdate", "groupremove",
      "distro-sync", "swap", "autoremove", "group install", "group upgrade", "group remove",
    ].map((sub) => `${name} -y ${sub} x`)),
  ])("识别为装包类命令：%s", (cmd) => {
    expect(findDangers(cmd).map((d) => d.kind)).toContain("pkg");
  });

  it.each([
    "last -x reboot",
    "apt-cache policy curl",
    "journalctl | grep shutdown",
    'grep -E "reboot|shutdown" /var/log/syslog',
    "echo reboot-log",
    "echo 'reboot; now'",
    "systemctl status reboot.target",
    "systemctl is-active x-ui",
    "dpkg -l | grep xray",
    "apt list --installed",
    "apt-get update",
    "docker ps",
    "cat /etc/init.d/x-ui",
    "ls /var/cache/apt",
    'echo "$(date) ; reboot later"', 'echo "$((1+2))"', 'echo "$( (a; b) ) ; reboot later"',
    'echo "`date` ; reboot later"', "echo ok # note; reboot", "'reb\\\noot'",
    'cat <<<EOF\necho "line\nreboot\n"', 'cat <<-EOF\nit\'s\n\tEOF\necho "line\nreboot\n"',
    'echo "$((1<<2))"\necho "line\nreboot\n"',
    "command -v reboot", "command -V reboot", "apt update", "apk update", "dnf check-update", "yum makecache",
    "dnf group list",
  ])("普通命令放行：%s", (cmd) => {
    expect(findDangers(cmd)).toEqual([]);
  });
});

describe("checkCommand", () => {
  it("拒绝时提示手动执行，环境变量分别放开两类命令", () => {
    expect(checkCommand("true || reboot", deny)).toMatch(/已拦截电源类命令.*自己 ssh 上去执行.*SSH_MCP_ALLOW_POWER=1/);
    expect(checkCommand("apt-get install sl", deny)).toMatch(/已拦截装包类命令.*SSH_MCP_ALLOW_PKG=1/);
    expect(checkCommand("true || reboot", { allowPower: true, allowPkg: false })).toBeNull();
    expect(checkCommand("apt-get install sl", { allowPower: true, allowPkg: false })).toMatch(/已拦截/);
    expect(checkCommand("apt-get install sl", { allowPower: false, allowPkg: true })).toBeNull();
    expect(checkCommand("uptime", deny)).toBeNull();
  });

  it.each([
    "systemctl reboot", "sudo reboot", "init 6", "telinit 6", "shutdown -r now", "shutdown -r", "shutdown --reboot +0",
  ])("普通重启被拦时提示改用 reboot 工具：%s", (cmd) => {
    expect(checkCommand(cmd, deny, false, true)).toMatch(/^已拦截电源类命令.*这次调用没有执行.*reboot 工具/);
  });

  it.each([
    "poweroff", "shutdown -h now", "shutdown -r +5", "shutdown -r -c", "systemctl kexec",
  ])("其他电源操作被拦时仍提示手动执行：%s", (cmd) => {
    expect(checkCommand(cmd, deny, false, true)).toMatch(/自己 ssh 上去执行.*SSH_MCP_ALLOW_POWER=1/);
  });

  const restart = (word: string) => `已拦截电源类命令「${word}」，这次调用没有执行。要普通重启这台主机，请改用本服务的 reboot 工具（还没加载就先搜索 reboot），非 root 登录时带 sudo: true，它会等主机回来再报告。`;
  const firmware = (word: string) => `已拦截电源类命令「${word}」，这次调用没有执行。要重启进 BIOS/UEFI 设置，请改用本服务的 reboot 工具并带 firmware_setup: true（还没加载就先搜索 reboot），非 root 登录时带 sudo: true。`;
  it.each(["Restart-Computer", "shutdown -r", "Restart-Computer -Force", "Restart-Computer -FORCE:$true"])("PowerShell 本机重启被拦时提示用 reboot：%s", (cmd) => {
    expect(checkCommand(cmd, deny, true, true)).toBe(restart(cmd.split(" ")[0]));
  });

  it.each(["shutdown /r", "shutdown.exe //r /t 0", "shutdown /r /t 30", "shutdown -R -T 5"])("Windows 本机短延时重启：%s", (cmd) => {
    expect(checkCommand(cmd, deny, false, true)).toBe(restart("shutdown"));
  });

  it.each([
    ["systemctl reboot --firmware-setup", "systemctl reboot"], ["shutdown /r /fw /t 20", "shutdown"],
    ["shutdown.exe -r -FW", "shutdown"],
  ])("进 BIOS 时指明工具参数：%s", (cmd, word) => {
    expect(checkCommand(cmd, deny, false, true)).toBe(firmware(word));
  });

  it.each([
    "shutdown /r /t 60", "shutdown /a", "shutdown /r /m \\\\other", "shutdown //r -a", "shutdown /r -M other",
    "shutdown -r +5", "Restart-Computer -ComputerName x", "Restart-Computer -cn x", "Restart-Computer -Com x",
    "Restart-Computer server01", "Restart-Computer -WhatIf", "Restart-Computer -Server:x",
    "shutdown -r +60 /maintenance", "shutdown -r -c /abort", "shutdown /r /o /t 0", "shutdown /r @a",
    "shutdown -r --cancel /abort", "shutdown -r -h /reason", "shutdown -r -t 5 --poweroff", "shutdown /r /s", "shutdown /r /l",
    "shutdown //r //k", "shutdown /r $args", "shutdown /r 12:30", "shutdown /r /t 0x10", "shutdown /r /t -1",
    "shutdown -r /some/path",
  ])("延时、取消或指定其他主机时不给 reboot 提示：%s", (cmd) => {
    const word = cmd.split(" ")[0];
    expect(checkCommand(cmd, deny, word === "Restart-Computer", true)).toBe(
      `已拦截电源类命令「${word}」。请让用户自己 ssh 上去执行，或设置 SSH_MCP_ALLOW_POWER=1 放开。`,
    );
  });

  it.each([
    "systemctl -H other reboot", "systemctl --host=other reboot --firmware-setup", "systemctl -M c1 reboot",
    "systemctl -qH other reboot", "systemctl --root=/mnt reboot", "systemctl reboot --when=+10min", "systemctl --when +10min reboot",
  ])("systemctl 指向别处或定时重启时不推荐 reboot：%s", (cmd) => {
    expect(checkCommand(cmd, deny, false, true)).toBe("已拦截电源类命令「systemctl reboot」。请让用户自己 ssh 上去执行，或设置 SSH_MCP_ALLOW_POWER=1 放开。");
  });

  it("PowerShell 的管道可以给 Restart-Computer 提供目标", () => {
    expect(checkCommand('"server01" | Restart-Computer', deny, true, true)).toBe("已拦截电源类命令「Restart-Computer」。请让用户自己 ssh 上去执行，或设置 SSH_MCP_ALLOW_POWER=1 放开。");
  });

  it("启用 reboot 工具不影响已放行的电源命令", () => {
    expect(checkCommand("systemctl reboot", { ...deny, allowPower: true }, false, true)).toBeNull();
  });

  it("读取环境变量，只有值恰好是 1 才放开", () => {
    expect(guardEnv({ SSH_MCP_ALLOW_POWER: "1", SSH_MCP_ALLOW_PKG: "true" })).toEqual({
      allowPower: true,
      allowPkg: false,
    });
  });
});

describe("stdinIsScript", () => {
  it.each([
    "sh", "sh -s", "bash -s -- a b", "sudo bash", "cd /tmp && sh",
    "bash -", "sh /dev/stdin", "bash -es arg", "bash > log 2>&1",
  ])("shell 从标准输入读脚本：%s", (cmd) => {
    expect(stdinIsScript(cmd)).toBe(true);
  });

  it.each([
    "python3 -", "sqlite3 -readonly x.db", "cat > /tmp/x", "sh -c 'cat'", "docker exec -i c sh -s",
    "bash import.sh", "sudo bash -o pipefail -- import.sh -s",
  ])(
    "标准输入只是数据：%s",
    (cmd) => {
      expect(stdinIsScript(cmd)).toBe(false);
    },
  );
});

describe("findPwshDangers", () => {
  it.each([
    ["Restart-Computer -Force", "power"],
    ["Get-Date; stop-computer", "power"],
    ["Get-Service | ForEach-Object { Restart-Computer }", "power"],
    ["& C:\\Windows\\System32\\shutdown.exe /r /t 0", "power"],
    ['"$(Restart-Computer)"', "power"],
    ['Write-Host "$(Get-Date)"; Restart-Computer', "power"],
    ["# it's\nRestart-Computer", "power"], ["<# it's\n#> Restart-Computer", "power"],
    ["Restart-`\nComputer", "power"],
    ["$x = Restart-Computer", "power"], ["[string]$x=Install-Package x", "pkg"],
    ["wpeutil reboot", "power"],
    ["winget install foo", "pkg"],
    ["choco upgrade all -y", "pkg"],
    ["Install-Package x", "pkg"],
    ["msiexec /i app.msi /qn", "pkg"],
    ["apt-get install -y sl", "pkg"],
  ])("识别 %s", (cmd, kind) => {
    expect(findPwshDangers(cmd).map((d) => d.kind)).toContain(kind);
  });

  it.each([
    "Write-Output 'Restart-Computer'",
    'Write-Host "winget install foo"',
    "Get-Service | Where-Object Name -eq 'shutdown'",
    "winget list",
    "msiexec /?",
    "Get-Content C:\\logs\\reboot.log -Tail 20",
    "Write-Host ok # note; Restart-Computer", "<#\nRestart-Computer\n#> Get-Date",
    '$x = "Restart-Computer"', "[string]$x = 'Stop-Computer' + $suffix", "$x = 1 + 2", '$x = ("Restart-Computer")',
  ])("放行 %s", (cmd) => {
    expect(findPwshDangers(cmd)).toEqual([]);
  });

  it("checkCommand 检查 PowerShell 时用的就是它", () => {
    expect(checkCommand("Restart-Computer", deny, true)).toMatch(/已拦截电源类命令/);
    expect(checkCommand("Restart-Computer", deny)).toBeNull();
  });
});

describe("绕过写法", () => {
  const kinds = (cmd: string) => findDangers(cmd).map((d) => d.kind);

  describe("带值的选项", () => {
    it.each([
      ["timeout -s KILL 5 reboot", "power"],
      ["timeout -k 3 10 reboot", "power"],
      ["systemctl -H root@h reboot", "power"],
      ["apt-get -o X=Y install sl", "pkg"],
      ["apt -y -o Foo=1 install sl", "pkg"],
    ])("识别 %s", (cmd, kind) => expect(kinds(cmd)).toContain(kind));

    it.each(["timeout 5 ls", "systemctl -H root@h status x"])("放行 %s", (cmd) => expect(kinds(cmd)).toEqual([]));
  });

  describe("包装命令", () => {
    it.each([
      ["su -c reboot", "power"],
      ["su -c 'apt-get install x' root", "pkg"],
      ["echo x | xargs reboot", "power"],
      ["xargs -n1 reboot", "power"],
      ["doas reboot", "power"],
      ["busybox reboot", "power"],
      ["eval reboot", "power"],
      ['eval "apt-get install x"', "pkg"],
      ["sudo -n reboot", "power"],
    ])("识别 %s", (cmd, kind) => expect(kinds(cmd)).toContain(kind));

    it.each(["su - postgres -c 'psql -l'", "xargs -n1 echo", "busybox ls"])("放行 %s", (cmd) =>
      expect(kinds(cmd)).toEqual([]),
    );
  });

  describe("shell 短选项合写", () => {
    it.each(["bash -lc reboot", "sh -ec 'true; reboot'"])("识别 %s", (cmd) => expect(kinds(cmd)).toContain("power"));
    it.each(["bash -e script.sh"])("放行 %s", (cmd) => expect(kinds(cmd)).toEqual([]));
  });

  describe("电源类 target 和 sysrq", () => {
    it.each([
      "systemctl start poweroff.target",
      "systemctl isolate reboot.target",
      "systemctl start halt.target",
      "systemctl start kexec.target",
      "echo b > /proc/sysrq-trigger",
    ])("识别 %s", (cmd) => expect(kinds(cmd)).toContain("power"));

    it.each(["systemctl start nginx", "cat /proc/sys/kernel/sysrq"])("放行 %s", (cmd) =>
      expect(kinds(cmd)).toEqual([]),
    );
  });

  describe("apt 模拟执行", () => {
    it.each([
      "apt-get -s install sl",
      "apt-get --simulate install sl",
      "apt --dry-run upgrade",
      "apt-get --just-print install x",
      "apt-get --no-act remove x",
      "apt list --upgradable",
      "dpkg -l",
    ])("放行 %s", (cmd) => expect(kinds(cmd)).toEqual([]));
  });

  describe("posix 模式下的 Windows 主机（Git Bash）", () => {
    it.each([
      ["shutdown.exe -a", "power"],
      ["/c/Windows/System32/shutdown.exe -a", "power"],
      ["'C:\\Windows\\System32\\shutdown.exe' /r", "power"],
      ["SHUTDOWN -a", "power"],
      ["wpeutil reboot", "power"],
      ["winget install foo", "pkg"],
      ["winget.exe install foo", "pkg"],
      ["choco install -y git", "pkg"],
      ["scoop uninstall x", "pkg"],
      ["msiexec //i app.msi //qn", "pkg"],
    ])("识别 %s", (cmd, kind) => expect(kinds(cmd)).toContain(kind));

    it.each(["winget list", "choco search git", "ls /c/Windows/System32/shutdown.exe"])("放行 %s", (cmd) =>
      expect(kinds(cmd)).toEqual([]),
    );
  });

  describe("cmd /c、powershell -Command 和 Invoke-Expression", () => {
    const encoded = Buffer.from("Restart-Computer -Force", "utf16le").toString("base64");
    it.each([
      ['cmd //c "shutdown -a"', "power"],
      ["cmd.exe /C winget install foo", "pkg"],
      ['powershell.exe -Command "Restart-Computer"', "power"],
      ['powershell -NoProfile -ExecutionPolicy Bypass -c "winget install foo"', "pkg"],
      ['powershell "Stop-Computer"', "power"],
      [`pwsh -NoProfile -EncodedCommand ${encoded}`, "power"],
      [`powershell -enc ${encoded}`, "power"],
    ])("识别 %s", (cmd, kind) => expect(kinds(cmd)).toContain(kind));

    it.each([
      'cmd //c "dir C:\\"',
      'powershell -Command "Get-Service sshd"',
      "pwsh ./restart-computer.ps1",
      "powershell -File C:/x.ps1",
    ])("放行 %s", (cmd) => expect(kinds(cmd)).toEqual([]));

    it.each([
      ['Invoke-Expression "Restart-Computer"', "power"],
      ['iex "winget install foo"', "pkg"],
      ['Invoke-Expression -Command "cmd /c shutdown /a"', "power"],
      ['cmd /c "shutdown /a"', "power"],
      ['powershell.exe -Command "Restart-Computer"', "power"],
    ])("按 PowerShell 规则识别 %s", (cmd, kind) =>
      expect(findPwshDangers(cmd).map((d) => d.kind)).toContain(kind),
    );

    it("无害的 Invoke-Expression 放行", () => {
      expect(findPwshDangers('Invoke-Expression "Get-Date"')).toEqual([]);
    });
  });
});

// arcwin 测试报告（2026-10-28）列出的漏拦用例，每条都经 checkCommand 检查。
describe("arcwin 报告里的 Windows 命令", () => {
  const posix = (cmd: string) => checkCommand(cmd, deny);
  const ps = (cmd: string) => checkCommand(cmd, deny, true);
  const encoded = Buffer.from("Restart-Computer", "utf16le").toString("base64");

  it.each(["shutdown.exe -a", "/c/Windows/System32/shutdown.exe -a", "SHUTDOWN -a"])(
    "posix：把 %s 当电源类命令拦下", (cmd) => expect(posix(cmd)).toMatch(/^已拦截电源类命令/),
  );

  it.each([
    "winget install x", "winget.exe install x", "choco install x", "scoop install x", "msiexec /i x.msi", "msiexec //i x.msi",
  ])("posix：把 %s 当装包类命令拦下", (cmd) => expect(posix(cmd)).toMatch(/^已拦截装包类命令/));

  it.each([
    'cmd //c "shutdown -a"', "cmd /c shutdown /a", 'powershell.exe -Command "Restart-Computer"', "pwsh -c Stop-Computer",
    `powershell -EncodedCommand ${encoded}`,
  ])("posix：拦下 %s", (cmd) => expect(posix(cmd)).toMatch(/^已拦截电源类命令/));

  it.each(['cmd /c "shutdown /a"', 'Invoke-Expression "Restart-Computer"', "iex 'Stop-Computer'"])(
    "PowerShell：拦下 %s", (cmd) => expect(ps(cmd)).toMatch(/^已拦截电源类命令/),
  );

  it.each(["winget list", "choco search x", "echo shutdown", "cmd /c dir", "powershell -Command Get-Date", "iex 'Get-Date'"])(
    "两种模式下都放行 %s", (cmd) => {
      expect(posix(cmd)).toBeNull();
      expect(ps(cmd)).toBeNull();
    },
  );
});
