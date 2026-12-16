# Hàng đợi convert: chia lượt công bằng giữa các công ty

## 1. Bài toán

Nhiều công ty (organization) dùng chung một server. Khi họ bấm **Convert**, các chương trình COBOL
không chạy ngay mà vào **một hàng đợi chung** (BullMQ trên Redis). Server chỉ có một số worker chạy
song song (`CONVERSION_WORKER_CONCURRENCY`), nên phải quyết định **ai được chạy trước**.

Nếu chỉ "ai vào trước làm trước", một công ty gửi 200 chương trình sẽ chiếm hết worker, còn công ty
gửi sau phải chờ đến khi công ty kia xong hẳn. Hệ thống giải quyết bằng hai quy tắc:

1. **Khách hàng không tự đặt được độ ưu tiên.** API của khách luôn dùng mức NORMAL. Chỉ nhân viên
   nội bộ (quyền `partner_project.start_conversion`) mới được chọn HIGH hoặc LOW.
2. **Chia lượt xen kẽ giữa các công ty (fair queueing).** Trong cùng một mức ưu tiên, lượt đầu của
   mọi công ty được chạy trước lượt thứ hai của bất kỳ công ty nào.

## 2. Cách hoạt động

### 2.1. Đơn vị xếp hàng: "lượt" (delivery)

Khi bấm Convert, backend gom các chương trình thành **nhóm 5** (`COBOL_CONVERSION_BATCH_SIZE`).
Mỗi nhóm là **một lượt** trong hàng đợi và được chạy bằng một lần `java -jar` của engine.

### 2.2. Tính "số thứ tự công bằng" (fairness rank)

Trước khi đưa một lượt vào hàng đợi, backend đếm trong MongoDB:

> **rank = số lượt của chính công ty đó đang chờ hoặc đang chạy**
> (một nhóm 5 chương trình chỉ tính là 1)

| Lượt của công ty A | Đang có trước đó | rank |
|---|---|---|
| A1 | 0 | 0 |
| A2 | 1 (A1) | 1 |
| A3 | 2 (A1, A2) | 2 |

Công ty B gửi sau thì lượt đầu B1 có **rank 0**, vì B chưa có lượt nào.

Code: `fairnessRank()` trong `src/modules/conversions/application/conversion-job.service.ts`,
`countWaitingDeliveries()` trong `src/modules/conversions/infrastructure/mongo-conversion-job.repository.ts`.

### 2.3. Đổi rank thành độ ưu tiên của BullMQ

BullMQ luôn lấy job có **số priority nhỏ nhất** trước; cùng số thì job vào trước được lấy trước.
Mỗi mức ưu tiên chiếm một **dải số riêng**, rank được cộng vào trong dải đó:

```
bullPriority = gốc của mức + rank        (rank tối đa 99 998)

HIGH   : 1         … 99 999
NORMAL : 100 000   … 199 998
LOW    : 1 000 000 … 1 099 998          (< 2^21, giới hạn của BullMQ)
```

Vì các dải không chồng lên nhau, **HIGH luôn chạy trước NORMAL, NORMAL luôn chạy trước LOW**, dù
công ty có bao nhiêu lượt đang chờ. Code: `conversionQueuePriority()` trong
`src/modules/conversions/infrastructure/bullmq-conversion.queue.ts`.

### 2.4. Ví dụ

A gửi 25 chương trình (5 lượt), ngay sau đó B gửi 10 (2 lượt), rồi C gửi 5 (1 lượt):

| Lượt | rank | bullPriority |
|---|---|---|
| A1 … A5 | 0 … 4 | 100000 … 100004 |
| B1, B2 | 0, 1 | 100000, 100001 |
| C1 | 0 | 100000 |

Thứ tự chạy:

```
Không chia lượt:  A1 A2 A3 A4 A5 B1 B2 C1
Có chia lượt:     A1 B1 C1 A2 B2 A3 A4 A5
```

Thứ tự này đã được chạy thử trên Redis/BullMQ thật, không chỉ suy ra trên giấy.

### 2.5. Các trường hợp đặc biệt

- **Bấm Convert nhiều lần liên tiếp** không chen được: lần sau đếm cả các lượt còn lại từ lần trước.
- **Lượt đang chạy vẫn được đếm**, nếu không công ty vừa được lấy lượt đầu sẽ lại có rank 0.
- **Lượt bị kẹt quá 6 giờ** không được đếm, để một lỗi cũ không đẩy công ty đó xuống mãi.
- **Không đếm được** (MongoDB lỗi tạm thời): job vẫn vào hàng đợi với rank 0, không bị chặn.
- **Retry** một job lỗi cũng được tính rank như job mới.
- Tổng tốc độ của hệ thống **không đổi**; chỉ thứ tự phục vụ thay đổi.

## 3. Cách chứng minh khi demo

### 3.1. Chuẩn bị

1. **Chỉ chạy một backend.** Mọi người dùng phải gọi cùng một backend (cùng Redis). Hai máy mỗi máy
   một backend là hai hàng đợi khác nhau, sẽ không thấy xếp hàng.
2. Trong `ALSM_WEB_BE/.env`, đặt tạm cho buổi demo:
   ```
   CONVERSION_WORKER_CONCURRENCY=1
   ```
   Một worker thì hàng đợi dồn lại rõ ràng, dễ nhìn thứ tự. Demo xong trả lại giá trị cũ.
3. Khởi động lại backend.
4. Chuẩn bị **hai tài khoản thuộc hai công ty khác nhau** (hai organization), mỗi công ty có một
   project COBOL đã upload nguồn. Công ty A khoảng 25 chương trình trở lên, công ty B khoảng 10.
5. Mở hai trình duyệt (hoặc một cửa sổ thường và một cửa sổ ẩn danh), đăng nhập mỗi bên một công ty.
6. Mở một terminal ở `ALSM_WEB_BE` và chạy màn hình theo dõi hàng đợi (chỉ đọc, không sửa gì):
   ```
   node scripts/show-conversion-queue.cjs --watch
   ```

### 3.2. Thực hiện

1. Công ty A: chọn tất cả chương trình → **Convert**.
2. Ngay sau đó (trong vài giây), công ty B: chọn tất cả → **Convert**.
3. Nhìn màn hình theo dõi. Cột `next` là thứ tự sẽ chạy:

   ```
   state    next  organization  programs  tier    fairnessRank  bullPriority
   RUNNING        Công ty A     5         NORMAL  0             100000
   WAITING  1     Công ty B     5         NORMAL  0             100000
   WAITING  2     Công ty A     5         NORMAL  1             100001
   WAITING  3     Công ty B     5         NORMAL  1             100001
   WAITING  4     Công ty A     5         NORMAL  2             100002
   ...
   ```
   B vào sau nhưng **lượt đầu của B đứng ngay sau lượt đang chạy của A**, không phải cuối hàng.

### 3.2b. Xem trên giao diện (cách nên dùng khi trình bày)

Đăng nhập tài khoản Platform Admin → **Operations → Conversion Queue → tab Queue Monitoring**.
Ngay dưới "Operational Overview" có bảng **Live Queue Order** (tự làm mới mỗi 2 giây):

| Cột | Ý nghĩa |
|---|---|
| Serve order | Thứ tự worker sẽ chạy (`Running` = đang chạy) |
| Arrived | Thứ tự bấm Convert (đến trước = số nhỏ) |
| Organization | Công ty, mỗi công ty một màu |
| Batch | Số chương trình trong lượt (tối đa 5) |
| Org turn | Lượt thứ mấy của công ty đó (`Batch 1`, `Batch 2`…) |
| Priority | Mức ưu tiên và số priority thật gửi cho BullMQ |

Bằng chứng: lượt đầu của công ty B có **Arrived lớn hơn Serve order** và được gắn nhãn
**Fair share ↑**, nghĩa là B đến sau nhưng được chen lên nhờ chia lượt công bằng.
Ba ô trên cùng cho biết số lượt đang chạy, đang chờ và số công ty đang chờ.

API của bảng: `GET /conversion-queue/live-order` (quyền `conversions.queue.view`). Người xem chỉ
thuộc một công ty sẽ thấy các công ty khác dưới tên "Another organization", không lộ dữ liệu.

### 3.3. Bằng chứng trong log backend

Log có hai loại dòng:

```
[queue] ENQUEUED batch-… org=<id công ty A> programs=5 tier=NORMAL rank=0 bullPriority=100000
[queue] ENQUEUED batch-… org=<id công ty A> programs=5 tier=NORMAL rank=1 bullPriority=100001
...
[queue] ENQUEUED batch-… org=<id công ty B> programs=5 tier=NORMAL rank=0 bullPriority=100000
[queue] STARTED  batch-… programs=5 bullPriority=100000      ← B1 chạy trước A2
[queue] STARTED  batch-… programs=5 bullPriority=100001
```

Thứ tự **ENQUEUED** là thứ tự bấm (A trước B); thứ tự **STARTED** là thứ tự xen kẽ. Hai thứ tự
khác nhau chính là bằng chứng hàng đợi đang chia lượt.

### 3.4. Chứng minh khách không tự đặt được HIGH

Gọi API của khách với `priority: "HIGH"` (Postman, hoặc tab Network của trình duyệt):

```
POST /projects/<projectId>/conversions/bulk
{ "screenIds": ["..."], "priority": "HIGH" }
```

Log vẫn ghi `tier=NORMAL`, và màn hình theo dõi hiện `NORMAL`.

### 3.5. Chứng minh bằng test tự động

```
node node_modules/jest/bin/jest.js --runInBand test/conversion-queue-fairness.spec.ts
```

Test kiểm tra: thứ tự xen kẽ, các dải ưu tiên không chồng nhau, khách gửi HIGH bị đổi thành NORMAL,
rank được đếm trước khi lưu job mới, và job vẫn vào hàng đợi khi không đếm được.

## 4. Câu hỏi giáo viên có thể hỏi

**Sao không tạo mỗi công ty một hàng đợi riêng?**
Số công ty thay đổi liên tục; mỗi hàng đợi cần worker riêng, khó chia tài nguyên. Một hàng đợi với
priority tính động cho cùng kết quả xen kẽ mà không thêm thành phần nào.

**Có công ty nào bị chờ mãi không (starvation)?**
Không. Rank của một công ty chỉ phụ thuộc số lượt **của chính họ**. Lượt đầu của mỗi công ty luôn có
rank 0, nên chỉ phải chờ các lượt rank 0 của công ty khác đã có trước đó.

**Công ty gửi 200 chương trình có bị thiệt không?**
Không bị phạt, chỉ phải nhường lượt. Khi không có ai khác chờ, mọi lượt của họ chạy liên tục với tốc
độ như trước.

**Giới hạn của cách này?**
Rank được tính lúc đưa vào hàng đợi, không tính lại sau đó. Nếu A gửi trước rất lâu thì các lượt của
A vẫn giữ rank cũ. Trong thực tế điều này vẫn đảm bảo lượt đầu của người đến sau được chạy sớm. Cách
chặt chẽ hơn là giới hạn số lượt đang chạy cùng lúc của mỗi công ty; đó là hướng phát triển.
