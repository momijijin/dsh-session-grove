# dsh-session-grove — Nhóm tự do

[English](../../README.md) · [简体中文](../../README.zh.md) · **Tiếng Việt**

`dsh-session-grove` bổ sung lớp phân nhóm tự do cho thanh bên của DSH Desktop. Bạn có thể gom các phiên từ nhiều không gian làm việc khác nhau vào cùng một nhóm **mà không thay đổi** không gian làm việc chính thức, nhật ký phiên hay tệp `workspace.json`; plugin lưu trữ dữ liệu phân nhóm hoàn toàn riêng biệt.

## Cài đặt

Cài đặt `dsh-session-grove` từ **chợ plugin DSH (dshmarket)** hoặc qua dòng lệnh CLI:

```bash
dsh plugin add dsh-session-grove
```

Khởi động lại DSH Desktop khi ứng dụng chủ yêu cầu. Khi nâng cấp từ tên gói cũ `dsh-session-groups`, dữ liệu sẽ không tự động chuyển đổi — hãy xem [hướng dẫn di chuyển](../MIGRATION-0.4.md).

## Tính năng cốt lõi

- **Nhóm lồng nhau tự do & kéo thả**: chuyển đổi linh hoạt giữa chế độ xem không gian làm việc mặc định và Nhóm tự do; hỗ trợ lồng tối đa 8 cấp, kéo thả sắp xếp hoặc đổi nhóm cha (bao gồm đưa về cấp gốc), tùy chọn biểu tượng và màu sắc, thu gọn nhánh và kéo chỉnh độ rộng thanh bên.
- **Quản lý phiên xuyên không gian làm việc**: gom phiên từ nhiều không gian làm việc vào một nhóm, tạo phiên mới trực tiếp trong nhóm, đổi tên, lưu trữ, tách nhánh (fork) và sao chép Session ID; tìm kiếm theo tiêu đề, không gian làm việc hoặc đường dẫn nhóm cùng bộ đếm trạng thái trên thanh tiêu đề.
- **Đóng băng khi lưu trữ**: trạng thái lưu trữ độc lập giữa phiên và nhóm; khi lưu trữ một nhóm, toàn bộ cây con sẽ bị khóa cấu trúc ở chế độ chỉ đọc trong khi các phiên bên trong vẫn mở xem bình thường.
- **Nhiều hồ sơ (Profile) kèm xem trước khác biệt**: quản lý nhiều bố cục nhóm đặt tên riêng, xem trước khác biệt ở chế độ chỉ đọc trước khi chuyển đổi, hoàn tác chuyển đổi và lưu trữ hồ sơ cũ.
- **Sắp xếp thông minh bằng AI (tùy chọn, mặc định tắt)**: chỉ gọi qua `ctx.llm` của ứng dụng chủ; cây ứng viên phân tầng có ảo hóa cho danh sách lớn, hai chế độ Nhanh/Chuyên sâu với số luồng đồng thời tùy chỉnh (`1..8`), thanh xác nhận ước tính ghim cố định, bản xem trước chỉnh sửa được có ảo hóa, bộ chọn đích theo yêu cầu, gộp nhóm hai bước an toàn, áp dụng có bảo vệ và hoàn tác nghiêm ngặt.
- **Tích hợp sẵn 19 ngôn ngữ & trang chi tiết bản địa hóa**: toàn bộ 19 từ điển giao diện được đóng gói đồng bộ và tự động theo ngôn ngữ của ứng dụng chủ theo thời gian thực, đi kèm 19 bản README bản địa.

## Tương thích & dữ liệu

- **Phạm vi tương thích DSH**: `>=0.2.0-rc.2 <0.4.0`, hỗ trợ đầy đủ **DeepSeek Harness chính thức `0.3.0-rc.2`** và **`DSH NEXT 2.0.28-next`**, cùng các phiên bản `0.2.x` đã xác minh.
- **Dữ liệu & sao lưu**: bản ghi nhóm được lưu tại `<dshHome>/storages/` với sao lưu `.bak` và cơ chế khôi phục nguyên tử. Dữ liệu không gian làm việc và nhật ký phiên chính thức không bao giờ bị ghi đè; khi gỡ plugin, dữ liệu nhóm vẫn được giữ lại.
- **Cấu hình & điều khiển AI**: toàn bộ công tắc tùy chọn (`diagnostics`, `debugProbe`, `controlApi`, `controlSessions`, `controlDestructive`, `organize`) và công cụ `session_grove_control` đều tắt theo mặc định; thao tác xóa cần xác nhận rõ ràng.

## Tài liệu

- [Hướng dẫn minh họa (tiếng Trung)](https://momijijin.github.io/dsh-session-grove-docs-site/)
- [Mục lục tài liệu](../INDEX.md) · [Ma trận tương thích](../COMPATIBILITY.md) · [Quốc tế hóa (i18n)](../I18N.md) · [Kiến trúc](../ARCHITECTURE.md) · [Hướng dẫn di chuyển](../MIGRATION-0.4.md)
- Giấy phép: MIT
