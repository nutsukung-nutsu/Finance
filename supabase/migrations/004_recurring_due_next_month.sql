-- รายจ่ายประจำที่ครบกำหนดเดือนถัดไป (รันใน Supabase > SQL Editor ครั้งเดียว)
alter table public.finance_recurring_expenses
    add column if not exists due_next_month boolean not null default false;

-- เดิมแก้รายการได้เฉพาะที่วันที่อยู่ในเดือนปัจจุบัน
-- เพิ่มข้อยกเว้น: รายจ่ายประจำของงวดเดือนนี้ที่ครบกำหนดเดือนถัดไป แก้/ชำระ/ลบได้
create or replace function public.enforce_current_month_transaction_writes()
returns trigger
language plpgsql
set search_path = public
as $$
declare
    current_month_start date := date_trunc('month', timezone('Asia/Bangkok', now()))::date;
    next_month_start date := (date_trunc('month', timezone('Asia/Bangkok', now())) + interval '1 month')::date;
    after_next_start date := (date_trunc('month', timezone('Asia/Bangkok', now())) + interval '2 month')::date;
    old_ok boolean;
    new_ok boolean;
begin
    old_ok := (old.transaction_date >= current_month_start and old.transaction_date < next_month_start)
        or coalesce(old.recurring_expense_id is not null and old.recurring_period = current_month_start
            and old.transaction_date >= current_month_start and old.transaction_date < after_next_start, false);
    if not old_ok then
        raise exception 'Transactions from previous months are read-only';
    end if;
    if tg_op = 'DELETE' then
        return old;
    end if;
    new_ok := (new.transaction_date >= current_month_start and new.transaction_date < next_month_start)
        or coalesce(new.recurring_period = current_month_start
            and new.transaction_date >= current_month_start and new.transaction_date < after_next_start, false);
    if not new_ok then
        raise exception 'Transactions can only be changed within the current month';
    end if;
    return new;
end;
$$;
