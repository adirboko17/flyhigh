-- אורח שקורא חוג פעיל נתקל במדיניות שקוראת לפונקציות האלה.
-- בלי EXECUTE על anon כל השאילתה נכשלת, גם כשיש מדיניות קריאה ציבורית.

grant execute on function public.instructor_owns_class(uuid) to anon;
grant execute on function public.instructor_substitutes_class(uuid) to anon;
grant execute on function public.is_admin() to anon;
