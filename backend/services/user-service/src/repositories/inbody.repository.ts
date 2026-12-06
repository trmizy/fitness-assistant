import { PrismaClient } from "../generated/prisma";

const prisma = new PrismaClient();

export const inbodyRepository = {
  async create(userId: string, data: any) {
    return prisma.inBodyEntry.create({
      data: {
        ...data,
        userId,
      },
    });
  },

  async findByUserId(userId: string) {
    return prisma.inBodyEntry.findMany({
      where: { userId },
      // Sắp xếp theo ngày đo (dateOnly), mỗi ngày một bản ghi, mới nhất trước (desc)
      orderBy: { dateOnly: "desc" },
    });
  },

  async findLatestByUserId(userId: string) {
    return prisma.inBodyEntry.findFirst({
      where: { userId },
      orderBy: { dateOnly: "desc" },
    });
  },

  // Truy vấn một dòng "lần đo gần nhất tại/trước một mốc thời gian" ngay trên DB, cho fitness-service
  // (fetchLatestInBodyOnOrBefore) vốn chỉ cần MỘT dòng mà trước đây phải tải toàn bộ lịch sử InBody của user qua HTTP rồi tự lọc.
  // Lọc theo timestamp đầy đủ `date` (không dùng `dateOnly`) để kết quả giống hệt cách lọc cũ phía client
  // (`new Date(e.date).getTime() <= cutoff.getTime()`).
  async findLatestByUserIdOnOrBefore(userId: string, cutoff: Date) {
    return prisma.inBodyEntry.findFirst({
      where: { userId, date: { lte: cutoff } },
      orderBy: { date: "desc" },
    });
  },

  async findById(id: string) {
    return prisma.inBodyEntry.findUnique({
      where: { id },
    });
  },

  async update(id: string, data: any) {
    return prisma.inBodyEntry.update({
      where: { id },
      data,
    });
  },

  async upsertByUserAndDate(
    userId: string,
    dateOnly: Date,
    createData: any,
    updateData: any,
  ) {
    return prisma.inBodyEntry.upsert({
      where: { inbody_entries_user_id_date_only_key: { userId, dateOnly } },
      create: { ...createData, userId },
      update: updateData,
    });
  },

  async delete(id: string) {
    return prisma.inBodyEntry.delete({
      where: { id },
    });
  },
};
