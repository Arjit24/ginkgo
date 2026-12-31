-- Monthly revenue per customer
with paid as (select customer_id, amount, created_at from shop.orders where status = 'paid'),
unused as (select 1)
select c.id as customer_id, c.name, date_trunc('month', p.created_at) as month, sum(p.amount) as revenue
from customers c join paid p on p.customer_id = c.id
where c.region in ('EU', 'US') and c.deleted_at is null
group by 1, 2, 3
order by revenue desc
limit 100;
