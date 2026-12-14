-- Track the installment month an interest payment covers separately from its received date.
alter table payments add column if not exists interest_month date;
