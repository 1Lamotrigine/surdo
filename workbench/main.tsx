import {createRoot} from 'react-dom/client';
import {Workbench} from './workbench';
import type {Snippet} from './types';
const element = document.getElementById('workbench')!;
document.documentElement.dataset.theme = localStorage.getItem('gesture:theme') || 'dark';
const examples = [
 ['Подключение','SELECT current_database(), current_user, version();'],
 ['Комнаты','SELECT * FROM public.rooms_room ORDER BY id DESC LIMIT 20;'],
 ['Состояние словаря','SELECT status, count(*) FROM public.dictionary_sign GROUP BY status ORDER BY count(*) DESC;'],
 ['Сообщения','SELECT room_id, count(*) FROM public.rooms_message GROUP BY room_id;'],
 ['Переведённые фразы','SELECT room_id, count(*) FROM public.pipeline_utterance GROUP BY room_id;'],
 ['Размер таблиц',"SELECT relname, pg_size_pretty(pg_total_relation_size(relid)) FROM pg_stat_user_tables ORDER BY pg_total_relation_size(relid) DESC;"],
];
examples.push(
 ['Схемы', 'SELECT schema_name FROM information_schema.schemata ORDER BY 1;'],
 ['Таблицы проекта', "SELECT table_schema, table_name FROM information_schema.tables WHERE table_schema IN ('public','workspace') ORDER BY 1,2;"],
 ['Столбцы словаря', "SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name='dictionary_sign' ORDER BY ordinal_position;"],
 ['Первичные ключи', "SELECT table_name, constraint_name FROM information_schema.table_constraints WHERE constraint_type='PRIMARY KEY' AND table_schema='public';"],
 ['Связи таблиц', "SELECT conrelid::regclass, confrelid::regclass, pg_get_constraintdef(oid) FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace;"],
 ['Индексы словаря', "SELECT indexname, indexdef FROM pg_indexes WHERE schemaname='public' AND tablename='dictionary_sign';"],
 ['Представления', "SELECT viewname, definition FROM pg_views WHERE schemaname IN ('public','workspace');"],
 ['Последовательности', "SELECT sequencename, increment_by FROM pg_sequences WHERE schemaname='public';"],
 ['Размер базы', 'SELECT pg_size_pretty(pg_database_size(current_database()));'],
 ['Участники комнат', 'SELECT room_id, count(*) AS participants FROM public.rooms_participant GROUP BY room_id ORDER BY participants DESC;'],
 ['Клипы на жест', 'SELECT sign_id, count(*) AS clips FROM public.dictionary_signclip GROUP BY sign_id ORDER BY clips DESC LIMIT 20;'],
 ['Очередь слов', 'SELECT * FROM public.dictionary_unknownword ORDER BY id DESC LIMIT 20;'],
 ['Последние фразы', 'SELECT * FROM public.pipeline_utterance ORDER BY id DESC LIMIT 10;'],
 ['Комнаты и чат', 'SELECT r.id, count(m.id) AS messages FROM public.rooms_room r LEFT JOIN public.rooms_message m ON m.room_id=r.id GROUP BY r.id ORDER BY messages DESC;'],
 ['План выборки', 'EXPLAIN SELECT * FROM public.dictionary_sign WHERE id=1;'],
 ['Транзакция с откатом', 'CREATE TEMP TABLE example_numbers (id integer PRIMARY KEY); INSERT INTO example_numbers VALUES (1),(2); SELECT * FROM example_numbers;'],
);
const snippets:Snippet[] = examples.map(([title,sql],i)=>({id:i===0?'starter':String(i),category:'Защита проекта',title,sql,description:title}));
createRoot(element).render(<Workbench user={{id:Number(element.dataset.user),full_name:element.dataset.name!}} snippets={snippets}/>);
