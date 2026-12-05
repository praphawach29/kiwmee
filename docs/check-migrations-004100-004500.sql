-- ตรวจว่า migration …004100–…004500 (แพ็กเกจ B3–B8) รันบนโปรเจกต์ Kiwmee แล้วหรือยัง
-- อ่านอย่างเดียว ไม่แก้อะไร · รันใน Supabase SQL Editor ของโปรเจกต์ Kiwmee (ezubgqeqdipwfnmorqkj)
-- ทุกแถวต้องเป็น true — แถวไหน false = ไฟล์ migration นั้นยังไม่ได้รัน (รันตามลำดับเลขไฟล์)
select '004100_plan_limits'          as migration, to_regprocedure('public.plan_limit(text,text)') is not null as applied
union all
select '004200_plan_billing',          to_regclass('public.plan_trials') is not null
union all
select '004300_loyalty_pause_expiry',  to_regclass('public.loyalty_pauses') is not null
union all
select '004400_platform_plan_admin',   to_regclass('public.platform_plan_changes') is not null
union all
select '004500_owner_notices',         to_regclass('public.owner_notices') is not null
order by migration;
