---
title: Prompt giao Phase 2 của Tenvyr cho DeepSeek
status: historical
completion: completed
superseded_by:
  - docs/operations/tenvyr-cli.md
  - docs/architecture/workbench.md
audience:
  - developer
last_verified: 2026-12-22
sources:
  - docs/archive/plans/multi-agent-orchestrator/PHASE_2.md
  - docs/archive/plans/multi-agent-orchestrator/PLAN.md
  - docs/archive/plans/interactive-cli/PLAN.md
  - docs/README.md
---

# Giao Phase 2 cho DeepSeek

Bản lưu prompt dùng cho [Phase 2](PHASE_2.md). Các đường dẫn trong prompt phản ánh thời điểm giao việc. Xem [báo cáo kiểm thử](PHASE_2_REPORT.md) để biết kết quả.

~~~text
Bạn phụ trách triển khai trọn Phase 2 của Tenvyr trong repo đang mở.
Hãy sửa code và chạy kiểm thử ngay sau khi đọc tài liệu. Tiếp tục qua
2A → 2B → 2C → 2D trong cùng phiên nếu có thể. Không dừng ở việc viết plan,
không chờ duyệt từng bước thông thường. Trao đổi và báo cáo bằng tiếng Việt.

Mục tiêu người dùng
Từ thư mục con của một Git repo trên Ubuntu/WSL2, tôi chạy tenvyr, nhập
một mục tiêu và xem đội agent được đề xuất. Sau khi tôi đồng ý về phạm vi,
quyền và chi phí, hệ thống lập kế hoạch, giao việc, kiểm tra kết quả.
Tôi có thể rời terminal, xem lại cùng run ở CLI hoặc Workbench, từ chối
một yêu cầu, hủy run và gửi yêu cầu tiếp nối trên phần việc chưa commit.

Đọc trước khi sửa
1. AGENTS.md và docs/README.md. Đối chiếu contracts, code, test hiện hành
   và docs/reference/implementation-status.json.
2. docs/plans/active/multi-agent-orchestrator/PHASE_2.md là kế hoạch thực thi.
   Đọc thêm mục Phase 2 trong PLAN.md cùng thư mục và
   docs/plans/active/interactive-cli/PLAN.md để hiểu trải nghiệm mong muốn.
3. Kiểm tra git status --short, git rev-parse --short HEAD và file untracked.
   Phase 1A–1C có thể chỉ tồn tại ở working tree. Kiểm tra CodexAccount,
   CodexSession, CodexAccountsIntegrationCheck, roleIsolation và quotaPaused.
   Nếu thiếu, nêu chính xác baseline bị thiếu. Chỉ tiếp tục phần độc lập.
   Không reset, stash, clean, checkout đè, tự commit, push hoặc gửi repo ra ngoài.
4. Trên Windows chỉ dùng PowerShell để gọi Ubuntu theo AGENTS.md, ví dụ
   wsl.exe --distribution Ubuntu --cd /mnt/c/Users/hi/src/personal_repos/Tenvyr --exec bash -lc 'git status --short'
   Trên Ubuntu chạy Bash trực tiếp. Giữ đường dẫn cài Tenvyr tách khỏi repo đích.

Thứ tự triển khai
2A. Tạo packages/cli với bin tenvyr. Dùng Node, pnpm workspace và manifest
    trong scripts/dev.mjs. Bắt đầu bằng test tìm đúng Git root từ đường dẫn
    có khoảng trắng và test hai terminal cùng mở. Sau đó triển khai kiểm tra
    readiness, khởi động có đồng ý, nhận diện tiến trình sở hữu và worktree.
    Không chạy script hoặc đọc .env của repo đích để khởi động Tenvyr.
2B. Tái sử dụng typed client, guards và mẫu New Run. Chọn từng vai trò
    theo lựa chọn tường minh → cấu hình đã lưu → connection đủ điều kiện
    theo ID ổn định. Giải thích lựa chọn, quyền, quota và giới hạn trước khi
    chạy. Giữ roleIsolation, model allowlist và consent. Một lần gửi dùng
    một idempotencyKey. Chứng minh mất phản hồi rồi thử lại vẫn chỉ tạo một run.
2C. Bổ sung input còn thiếu cho planner, khóa các thao tác ghi có thể xung đột
    ở backend, hiển thị tiến độ và bằng chứng thật ở CLI lẫn Workbench.
    Hỗ trợ /status, /diff, /approve, /deny, /cancel, /exit và tenvyr resume.
    Ctrl+C khi đang chạy chỉ detach. Resolve wait dùng runId, cancel và
    reattach dùng executionId. Phân biệt chờ quyết định với phê duyệt công cụ.
2D. Bổ sung followUpGoal tùy chọn xuyên suốt client, gateway và Java.
    Kiểm tra route POST /api/workbench/commands/executions/:executionId/continue
    đang thiếu trong GatewayRoutes.java. Xử lý khóa UQ_handoff_source_bundle,
    trùng lệnh, đổi mục tiêu, client cũ, tranh chấp chuyển và release lease.
    Tiếp nối tạo execution con và giữ diff chưa commit. /new tách ngữ cảnh.

Ràng buộc
- Java control plane giữ quyền điều phối, phê duyệt, ngân sách, deadline,
  idempotency và lease. CLI không truy cập DB, chạy trực tiếp provider,
  tự phê duyệt, tự đổi subscription hoặc nới quyền. Giữ form web hiện có.
- Codex App Server Phase 1 là read-only. Không đổi sandbox để làm test pass.
  Dùng fixture có quyền ghi trong worktree tạm để chứng minh một thay đổi thật.
  Nếu runtime không cung cấp bằng chứng, hiển thị unknown. Không giả lập
  kết quả rồi công bố đã kiểm chứng với provider thật.
- Không đọc file xác thực, in secret, đăng nhập thay tôi, dùng quota thật
  hoặc chạm DB thật. Dùng fixture và PostgreSQL dùng một lần. Chỉ chạy
  thử nghiệm có phí khi tôi cấp phép riêng. Không mở rộng sang Phase 3–5.

Kiểm thử và bàn giao
Mỗi phần bắt đầu bằng một kiểm thử chứng minh hành vi cần bổ sung. Chạy
các gate trong PHASE_2.md, sửa lỗi rồi kiểm tra lại. Với mỗi thay đổi
implementation, cập nhật tài liệu hiện hành và implementation-status.json,
chạy pnpm verify:docs, pnpm verify:identity và git diff --check.
Ghi bằng chứng vào PHASE_2_REPORT.md cùng thư mục kế hoạch, có frontmatter
đúng quy ước repo. Ghi rõ phần xong, file, lệnh, PASS/FAIL/SKIP, lý do,
giới hạn và bước kế tiếp. Khi đổi phiên, đọc report, đối chiếu git diff
và tiếp tục từ mục chưa đạt. Nếu có blocker, xử lý phần độc lập còn lại.

Khi bàn giao, cho tôi lệnh cài và chạy đã thử, ví dụ sử dụng từ thư mục
con, bằng chứng cold/warm, cùng một run sau reconnect, một child sau retry
và diff còn nguyên. Nêu phần chưa kiểm chứng. Bắt đầu Phase 0 và 2A ngay.
~~~
