-- Mục tiêu "Giảm mỡ + tăng cơ". Chỉ thêm giá trị enum, không sửa dữ liệu đang có.
-- Lưu ý rollback: code user-service cũ không đọc được hàng đã chọn RECOMPOSITION.
ALTER TYPE "Goal" ADD VALUE IF NOT EXISTS 'RECOMPOSITION';
